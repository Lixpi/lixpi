"""Only the deployment can configure origins and credentials."""

import http.client
import json
from pathlib import Path
import re
import ssl
from urllib.parse import urlencode, urlsplit


def request(settings, method, path, payload, key=None):
    url = urlsplit(settings["origin"])
    if (url.scheme != "https" or not url.hostname or url.username is not None
            or url.password is not None or url.path or url.query or url.fragment
            or not re.fullmatch(r"/[a-zA-Z0-9._/-]*", path)
            or "//" in path or set(path.split("/")) & {".", ".."}):
        raise ValueError("Invalid operator endpoint")
    if method not in ("GET", "POST", "PUT", "PATCH", "DELETE"):
        raise ValueError("Invalid method")
    context = ssl.create_default_context(cafile=settings.get("caFile"))
    if "certFile" in settings:
        context.load_cert_chain(settings["certFile"], settings["keyFile"])
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    if key is not None:
        if not re.fullmatch("[a-zA-Z0-9:._-]{1,256}", key):
            raise ValueError("Invalid request identity")
        headers["Idempotency-Key"] = key
    token = None
    if "tokenFile" in settings:
        token = Path(settings["tokenFile"]).read_bytes().strip()
        if not token or b"\r" in token or b"\n" in token:
            raise RuntimeError("Missing credential")
        headers["Authorization"] = "Bearer " + token.decode("ascii")
    data = json.dumps(payload, allow_nan=False, separators=(",", ":")).encode()
    if method == "GET":
        if not isinstance(payload, dict) or any(type(item) not in (str, int, bool) for item in payload.values()):
            raise ValueError("Invalid query")
        path += ("?" + urlencode(payload)) if payload else ""
        data = None
    connection = http.client.HTTPSConnection(url.hostname, url.port, timeout=12, context=context)
    try:
        connection.request(method, path, body=data, headers=headers)
        response = connection.getresponse()
        if not 200 <= response.status < 300 or response.headers.get_content_type() != "application/json":
            raise RuntimeError("Operation unavailable")
        body = response.read(1024 * 1024 + 1)
        if len(body) > 1024 * 1024 or (token and token in body):
            raise RuntimeError("Invalid upstream response")
        return json.loads(body.decode())
    finally:
        connection.close()


def external(config, scope, method, payload):
    connection_id = payload["connectionId"]
    connection = config["connections"][connection_id]
    if method == "external/connection":
        return {"connectionId": connection_id, "tenantId": scope["tenantId"],
                "workspaceIds": [scope["workspaceId"]], "allowedOrigins": [connection["origin"]]}
    endpoint = payload["endpoint"]
    if (endpoint["origin"] != connection["origin"]
            or {"method": endpoint["method"], "path": endpoint["path"]} not in connection["routes"]):
        raise ValueError("Unregistered operation")
    result = request(connection, endpoint["method"], endpoint["path"], payload["input"], payload.get("idempotencyKey"))
    return {"outcome": "completed", "output": result}
