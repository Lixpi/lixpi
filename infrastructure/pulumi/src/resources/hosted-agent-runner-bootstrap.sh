umask 077
if ! command -v aws >/dev/null || ! command -v jq >/dev/null || ! command -v iptables >/dev/null; then
    dnf install -y awscli-2 jq iptables
fi
install -d -m 0700 /etc/lixpi-agent-runner /var/lib/lixpi-agent-runner/state
install -d /etc/systemd/system/ecs.service.d

printf '%s' "$RUNNER_CONFIG_JSON" > /etc/lixpi-agent-runner/runner-template.json
printf '%s' "$RUNNER_EGRESS_JSON" > /etc/lixpi-agent-runner/egress.json
printf '%s\n' "AWS_DEFAULT_REGION=$RUNNER_REGION" "RUNNER_GROUP=$RUNNER_GROUP" "DRAIN_HOOK=$DRAIN_HOOK" > /etc/lixpi-agent-runner/host.env
printf '%s\n' "ECS_CLUSTER=$RUNNER_CLUSTER" "ECS_RESERVED_MEMORY=$RUNNER_RESERVED_MEMORY_MIB" "ECS_IMAGE_PULL_BEHAVIOR=prefer-cached" "ECS_ENABLE_TASK_IAM_ROLE_NETWORK_HOST=$RUNNER_BEDROCK_ENABLED" "ECS_AVAILABLE_LOGGING_DRIVERS=[\"awslogs\"]" >> /etc/ecs/ecs.config

# A named bridge gets Docker's embedded resolver. In egress mode it may
# forward queries only to the operator's approved public resolver.
dns_resolver=$(jq -r '.dnsResolver // empty' /etc/lixpi-agent-runner/egress.json)
if [ -n "$dns_resolver" ]; then
    dns_config=$(mktemp /etc/docker/daemon.XXXXXX)
    if [ -f /etc/docker/daemon.json ]; then
        jq --arg dns "$dns_resolver" '.dns = [$dns]' /etc/docker/daemon.json > "$dns_config"
    else
        jq -n --arg dns "$dns_resolver" '{dns: [$dns]}' > "$dns_config"
    fi
    mv -f "$dns_config" /etc/docker/daemon.json
fi

tee /usr/local/sbin/lixpi-agent-runner-host >/dev/null <<'HOST_SCRIPT'
#!/bin/sh
set -eu
umask 077

config_dir=/etc/lixpi-agent-runner
runtime_dir=/run/lixpi-agent-runner
state_dir=/var/lib/lixpi-agent-runner/state
bridge=lixpi-agent-sbx
namespace=Lixpi/AgentRunner

aws() {
    AWS_MAX_ATTEMPTS=1 command aws --cli-connect-timeout 3 --cli-read-timeout 3 "$@"
}

metadata_token() {
    curl -fsS --max-time 3 -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' http://169.254.169.254/latest/api/token
}

metadata() {
    curl -fsS --max-time 3 -H "X-aws-ec2-metadata-token: $token" "http://169.254.169.254/latest/meta-data/$1"
}

configure_network() {
    local network egress resolver cidr internal
    network=$(jq -er '.network' "$config_dir/runner-template.json")
    egress="$config_dir/egress.json"
    internal=false
    set -- --driver bridge --ipv6=false --opt "com.docker.network.bridge.name=$bridge" --opt com.docker.network.bridge.enable_icc=false
    if ! jq -e '.httpsCidrs != null' "$egress" >/dev/null; then
        internal=true
        set -- "$@" --internal
    fi
    if ! docker network inspect "$network" >/dev/null 2>&1; then
        docker network create "$@" "$network" >/dev/null
    fi
    docker network inspect "$network" | jq -e --arg bridge "$bridge" --argjson internal "$internal" '
        .[0] | .Driver == "bridge" and .EnableIPv6 == false and .Internal == $internal
        and .Options["com.docker.network.bridge.name"] == $bridge
        and .Options["com.docker.network.bridge.enable_icc"] == "false"
    ' >/dev/null

    # Block host services and metadata before permitting any forwarded traffic.
    iptables -w -C INPUT -i "$bridge" -j DROP 2>/dev/null || iptables -w -I INPUT 1 -i "$bridge" -j DROP
    ip6tables -w -C INPUT -i "$bridge" -j DROP 2>/dev/null || ip6tables -w -I INPUT 1 -i "$bridge" -j DROP
    ip6tables -w -C FORWARD -i "$bridge" -j DROP 2>/dev/null || ip6tables -w -I FORWARD 1 -i "$bridge" -j DROP
    local rules
    rules=$(mktemp "$runtime_dir/firewall.XXXXXX")
    {
        printf '%s\n' '*filter' ':LIXPI_AGENT_EGRESS - [0:0]' '-F LIXPI_AGENT_EGRESS'
        printf '%s\n' "-A LIXPI_AGENT_EGRESS -o $bridge -j DROP"
        for cidr in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.168.0.0/16 224.0.0.0/3; do
            printf '%s\n' "-A LIXPI_AGENT_EGRESS -d $cidr -j DROP"
        done
        if jq -e '.httpsCidrs != null' "$egress" >/dev/null; then
            resolver=$(jq -er '.dnsResolver' "$egress")
            printf '%s\n' "-A LIXPI_AGENT_EGRESS -d $resolver -p udp --dport 53 -j RETURN" "-A LIXPI_AGENT_EGRESS -d $resolver -p tcp --dport 53 -j RETURN"
            local cidrs
            cidrs=$(jq -er '.httpsCidrs[]' "$egress")
            while IFS= read -r cidr; do
                printf '%s\n' "-A LIXPI_AGENT_EGRESS -d $cidr -p tcp --dport 443 -j RETURN"
            done <<CIDRS
$cidrs
CIDRS
        fi
        printf '%s\n' '-A LIXPI_AGENT_EGRESS -j DROP' 'COMMIT'
    } > "$rules"
    iptables-restore --wait --noflush < "$rules"
    rm -f "$rules"
    iptables -w -C DOCKER-USER -i "$bridge" -j LIXPI_AGENT_EGRESS 2>/dev/null || iptables -w -I DOCKER-USER 1 -i "$bridge" -j LIXPI_AGENT_EGRESS
}

prepare() {
    install -d -m 0700 "$runtime_dir/credentials" "$state_dir"
    rm -f "$state_dir/status.json"
    configure_network
    local token instance_id config
    token=$(metadata_token)
    instance_id=$(metadata instance-id)
    printf '%s\n' "$instance_id" | grep -Eq '^i-[0-9a-f]+$'
    config=$(mktemp "$runtime_dir/runner.XXXXXX")
    jq --arg id "$instance_id" '.runnerId = $id' "$config_dir/runner-template.json" > "$config"
    mv -f "$config" "$runtime_dir/runner.json"
}

cache_profiles() (
    local docker_config images image registry registry_region password
    docker_config=$(mktemp -d "$runtime_dir/docker.XXXXXX")
    trap 'rm -rf "$docker_config"' EXIT
    images=$(jq -er '[.profiles[].image, .graphEnvironmentImage] | unique[]' "$runtime_dir/runner.json")
    while IFS= read -r image; do
        if docker image inspect "$image" >/dev/null 2>&1; then
            continue
        fi
        registry="${image%%/*}"
        registry_region=$(printf '%s\n' "$registry" | sed -nE 's/^[0-9]{12}\.dkr\.ecr\.([a-z0-9-]+)\.amazonaws\.com(\.cn)?$/\1/p')
        if [ -n "$registry_region" ]; then
            password=$(aws ecr get-login-password --region "$registry_region")
            printf '%s' "$password" | docker --config "$docker_config" login --username AWS --password-stdin "$registry" >/dev/null
        fi
        timeout 90 docker --config "$docker_config" pull "$image" >/dev/null
    done <<IMAGES
$images
IMAGES
)

enroll() {
    local seed instance_id credential
    instance_id=$(jq -er '.runnerId' "$runtime_dir/runner.json")
    credential="$runtime_dir/credentials/nats.seed"
    if [ -f "$credential" ]; then
        return
    fi

    if ! seed=$(aws secretsmanager get-secret-value --secret-id "$RUNNER_GROUP/nats/$instance_id" --query SecretString --output text 2>/dev/null); then
        echo 'Waiting for the instance enrollment' >&2
        return 0
    fi
    if ! printf '%s\n' "$seed" | grep -Eq '^SU[A-Z2-7]+$'; then
        echo 'Instance enrollment does not contain a NATS user seed' >&2
        return 1
    fi
    cache_profiles
    if [ ! -e "$state_dir/drain-requested" ]; then
        printf '%s\n' "$seed" > "$credential.tmp"
        mv -f "$credential.tmp" "$credential"
    fi
}

maybe_publish_free_slots() {
    local now last_sent slots state_file
    now=$(date +%s)
    last_sent=0
    if [ -f "$runtime_dir/metrics-minute" ]; then
        read -r last_sent < "$runtime_dir/metrics-minute"
    fi
    if [ "$(( now / 60 ))" -eq "$last_sent" ]; then
        return
    fi

    state_file="$state_dir/status.json"
    slots=0
    if [ ! -e "$state_dir/drain-requested" ] && [ -f "$state_file" ] && [ "$(( now - $(stat -c %Y "$state_file") ))" -lt 60 ]; then
        slots=$(jq -er 'if .accepting == true then .freeSlots | numbers else 0 end' "$state_file") || slots=0
    fi
    printf '%s\n' "$(( now / 60 ))" > "$runtime_dir/metrics-minute"
    aws cloudwatch put-metric-data --namespace "$namespace" --metric-name FreeSlots --unit Count --value "$slots" --dimensions "AutoScalingGroupName=$RUNNER_GROUP"
}

tick() {
    local token desired_state instance_id status_file
    token=$(metadata_token)
    desired_state=$(metadata autoscaling/target-lifecycle-state)
    if [ "$desired_state" = Terminated ]; then
        touch "$state_dir/drain-requested"
        # The runner fences admissions and reports zero active instances only
        # once all pending starts and known sandbox removals have settled.
        status_file="$state_dir/status.json"
        if [ -f "$status_file" ] && [ "$(( $(date +%s) - $(stat -c %Y "$status_file") ))" -lt 60 ] && jq -e '.accepting == false and .activeInstances == 0 and .drained == true' "$status_file" >/dev/null 2>&1; then
            instance_id=$(metadata instance-id)
            aws autoscaling complete-lifecycle-action --lifecycle-action-result CONTINUE --instance-id "$instance_id" --auto-scaling-group-name "$RUNNER_GROUP" --lifecycle-hook-name "$DRAIN_HOOK"
        fi
    elif [ ! -e "$state_dir/drain-requested" ] && [ ! -f "$runtime_dir/credentials/nats.seed" ]; then
        systemctl start --no-block lixpi-agent-runner-enroll.service
    fi
    maybe_publish_free_slots
}

case "$1" in
    prepare) prepare ;;
    enroll) enroll ;;
    tick) tick ;;
    *) exit 2 ;;
esac
HOST_SCRIPT
chmod 0700 /usr/local/sbin/lixpi-agent-runner-host

tee /etc/systemd/system/lixpi-agent-runner-prepare.service >/dev/null <<'PREPARE_SERVICE'
[Unit]
Description=Prepare the isolated Docker network for Lixpi agent sandboxes
Wants=network-online.target
Requires=docker.service
After=network-online.target docker.service
Before=ecs.service
PartOf=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/lixpi-agent-runner-host prepare
PREPARE_SERVICE

tee /etc/systemd/system/ecs.service.d/lixpi-agent-runner.conf >/dev/null <<'ECS_DROP_IN'
[Unit]
Requires=lixpi-agent-runner-prepare.service
After=lixpi-agent-runner-prepare.service
PartOf=docker.service
ECS_DROP_IN

tee /etc/systemd/system/lixpi-agent-runner-enroll.service >/dev/null <<'ENROLL_SERVICE'
[Unit]
Description=Fetch the per-instance NATS enrollment and warm the sandbox images
Requires=lixpi-agent-runner-prepare.service
After=lixpi-agent-runner-prepare.service

[Service]
Type=oneshot
EnvironmentFile=/etc/lixpi-agent-runner/host.env
ExecStart=/usr/local/sbin/lixpi-agent-runner-host enroll
ENROLL_SERVICE

tee /etc/systemd/system/lixpi-agent-runner-host.service >/dev/null <<'HOST_SERVICE'
[Unit]
Description=Handle Lixpi agent runner enrollment, drain and capacity
After=lixpi-agent-runner-prepare.service
Requires=lixpi-agent-runner-prepare.service

[Service]
Type=oneshot
EnvironmentFile=/etc/lixpi-agent-runner/host.env
ExecStart=/usr/local/sbin/lixpi-agent-runner-host tick
HOST_SERVICE

tee /etc/systemd/system/lixpi-agent-runner-host.timer >/dev/null <<'HOST_TIMER'
[Unit]
Description=Check the Lixpi agent runner host lifecycle

[Timer]
OnActiveSec=1s
OnUnitInactiveSec=5s
AccuracySec=1s

[Install]
WantedBy=timers.target
HOST_TIMER

chmod 0644 /etc/systemd/system/lixpi-agent-runner-* /etc/systemd/system/ecs.service.d/lixpi-agent-runner.conf
systemctl daemon-reload
systemctl enable lixpi-agent-runner-host.timer ecs.service
systemctl restart --no-block docker.service
systemctl start --no-block lixpi-agent-runner-host.timer ecs.service
