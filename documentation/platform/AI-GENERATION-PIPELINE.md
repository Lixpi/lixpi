---
title: AI Generation Pipeline
description: How Lixpi resolves authoritative context, runs Capabilities, executes selected reasoning and media models, and settles generated output through shared Asset lineage.
---

# AI Generation Pipeline

The enabled conversation workspace uses Deep Agents for discussion and planning, with typed media tools backed by durable domain executors. The API owns authorization, model selection, lineage, provider usage receipts, cancellation, and Asset settlement. An enrolled `lixpi-agent-runner` executes the built-in graph and provider calls through `@lixpi/agent-runtime`. It receives the context and references the API authorized for the concrete operation.

## Conversational execution

An accepted message enters the main Deep Agents loop without allocating media nodes or making a preliminary classification call. The agent chooses whether to respond, inspect authorized context, read a Skill, call a Tool, ask for input, or delegate to a domain expert exposed by the Capability catalog. The [agent execution diagram and contract](../../services/api/src/llm/README.md#agent-reasoning-and-execution) explain the boundary between those decisions and Lixpi's deterministic access, target, delegation and budget checks. Selecting an image/video model is a preference for a future requested action and does not authorize generation.

The installed `media-pipeline` Capability owns validated dependency plans and exposes only its installed operation handlers. Media Sequence editing and export are unplugged; their module, integration and render-worker source are retained for later work. The canvas image/video switch and generation controls remain available. Unsupported generation routes fail before media admission.

Each metered model call has an individual provider-usage authorization and durable response and usage receipts. Checkpoint recovery reuses saved responses. Uncertain paid submissions require reconciliation before the same operation can proceed. A configured local reasoning model is selectable for authorized accounts when their designated runner advertises it. The runner owns the endpoint and credentials, and a turn uses the advertised revision it was admitted with. The local route has no hosted fallback. Pending media tools yield the conversation owner and resume from persisted completion data with the original native tool-call identity. Input questions use checkpointed interrupt IDs, and execution limits require a human follow-up before allocating another budget.

The explicit media-generation path used by existing output controls has its own provider graph and selected model axes. The API prepares the authorized inputs and dispatches that workflow to an enrolled runner.

## Request flow

```text
validate request
  → resolve authoritative Workspace and prompt context
  → resolve and execute required Capabilities
  → resolve provider-safe media references
  → dispatch the authorized workflow to an enrolled runner
  → run selected reasoning models on the runner
  → plan concrete media lineage through API callbacks
  → execute image, video, or Capability media strategy on the runner
  → settle output into preassigned Assets
  → report usage and clean up transient state
```

The submitted conversation Asset is authoritative. The API acquires its lease, reads the latest ProseMirror document, extracts typed prompt-reference atoms, and reauthorizes every Asset and Capability identity against the active workspace and organization. Browser-serialized history and parallel reference lists are not trusted.

## Capability preflight

Capability resolution seals manifests and resources before execution. A `required` Tool runs before reasoning fanout. A `model-required` Tool runs once inside each selected reasoning provider's continuation loop. A `model-choice` Tool remains optional.

A media-generating Capability can return ordinary provider-neutral instructions and references, or a typed `capabilityMediaExecutionPlan`. The abstract Capability runtime forwards either contract without provider logic. The retained, disabled Character Creator implementation uses the typed plan path; the retained, disabled Style Extraction implementation uses the instruction/reference path. Neither module is installed in the current application.

Every Capability module publishes a required description sheet with purpose, expected inputs, best-result guidance, limitations, and qualitative cost and latency. Authorized catalog responses carry the same metadata used by prompt-reference hover and focus cards.

## Reasoning and media axes

Reasoning and media models are independent selected axes. The reasoning provider can emit `generate_image` or `generate_video`; the matching router invokes the selected media model in a transient provider workflow. Matrix requests enumerate concrete reasoning/media combinations and isolate failures by run.

The AI model catalog also returns synchronized configuration controls for each reasoning and media model. A matrix request carries one configuration group per selected model. The API validates every value against that model's catalog controls, applies the synchronized default when a stored value is invalid, and places only the resolved model-specific values in `ProviderState`. OpenAI receives effort, reasoning mode, and response verbosity where supported. Anthropic receives effort with its reviewed thinking mode. Google receives thinking level on reviewed reasoning models. Image providers receive only their reviewed size, aspect-ratio, resolution, quality, or background controls. Parameters marked `needs-implementation-investigation` in the AI Model Registry are not included in the catalog or provider requests.

Capability policies can constrain the selected axes through their registered contracts. A policy cannot silently substitute a different media model.

## Capability media strategies

`ProviderState.capabilityMediaExecutionPlan` carries a provider-neutral plan from Capability preflight to `ImageRouter`. The Capability package owns `CapabilityMediaStrategyRegistry`, the shared media DAG executor, and each concrete module strategy. A module publishes its strategies through `CapabilityModuleDefinition`; the runner installs them through the catalog. Common strategy and DAG layers contain no provider-name checks.

Media DAG nodes declare ordering dependencies and optional named output bindings. An output binding identifies an earlier node, assigns its result a consumer-facing binding key, and states whether the result is required. The runner releases only dependency-ready nodes, supplies dependency and bound outputs to the execution callback, and marks a node blocked without invoking it when a required producer completed without an output. This separates reusable sequencing/output-flow mechanics from module-owned decisions about what an output means or how a provider consumes it.

```ts
{
    nodeId: 'body-front',
    dependsOn: ['head-front-neutral'],
    outputBindings: [{
        bindingKey: 'generated-identity-anchor',
        sourceNodeId: 'head-front-neutral',
        required: true,
    }],
}
```

The binding key is module-owned and opaque to the runner. A future Capability can reuse the same contract for keyframes, masks, layouts, calibration renders, audio stems, or any other generated prerequisite without adding a concrete Capability branch to shared infrastructure. Optional bindings preserve dependency ordering while allowing the consumer to execute without a producer result; required bindings settle the consumer as blocked and expose the missing key and producer ID to the module callback.

The retained, disabled Character Creator strategy documents a concrete use of this media interface. It is not registered in the current application:

1. reauthorizes canonical or original source Assets;
2. analyzes source pixels with the selected reasoning model;
3. writes lossless role crops to transient storage;
4. renders the neutral-front identity portrait as the required generated identity anchor;
5. releases the remaining dependency-ready shots with bounded concurrency and one provider attempt per shot, binding the generated anchor into each request;
6. attaches the shot's deterministic text-free neutral-mannequin pose image and adapts the anchor, source evidence, and controls through the selected image provider;
7. replaces each in-flight panel with every provider partial and publishes a new full-sheet composite, then replaces the last partial with the terminal shot result;
8. compares rendered shots with structured VLM assessment and optional NEX face similarity;
9. surfaces failed dimensions without automatically retrying or replacing pixels;
10. assembles one deterministic 3840x2560 PNG;
11. returns that PNG and its review trace to the normal image-settlement path;
12. clears transient objects on success, failure, or cancellation.

The default graph contains a detailed front face, a relaxed standing front body, and a natural walking profile body. The front face blocks and conditions every provider-generated dependent shot; the other ready shots may run concurrently after it succeeds. Provider partials are preview-only and never satisfy generated-output bindings, so a partial face can update the sheet without releasing dependent work. Free-form prompt text can request 3 to 10 shots and prioritize belongings, back views, face angles, outfit details, materials, or action poses. Automatic paid and semantic retries are disabled. A failed dependent shot remains visible as an unavailable cell while the runtime composes every successful shot. A failed identity anchor blocks all dependent provider work and fails the run visibly. Another attempt requires explicit user action and creates a preserved lineage variant.

Every durable media run can publish an extensible nested `items` tree with its progress payload. The API creates the run's pending media node when it accepts the request and streams the accumulated tree through that run's JetStream progress subject. The media node exposes a compact progress-ripple control; clicking it mounts the shared `@lixpi/ui-kit` timeline in the existing right sidebar. The control pulses only while the run is active. Switching the sidebar to another media node uses the accumulated node state restored by replay, then continues applying the same live stream without losing earlier steps. Runs that do not publish domain-specific items receive a generic media timeline, so image, video, Capability, Skill, and Tool execution share one component without sharing hardcoded step names. Heartbeats do not update DynamoDB. A terminal transition copies the accumulated progress into the request once, seals it into output provenance, and purges every JetStream subject for the request; accepted-node history mounts the same timeline from provenance.

## Provider capability profiles

Synchronized image models carry `imageReferenceCapabilities`. The profile declares reference budgets, identity budgets, supported conditioning modes, fidelity behavior, iterative-edit and control support, output pixel limits, and aspect ratios.

Provider adapters consume this profile and the same ordered reference roles. They reserve identity evidence before optional style, structure, or pose controls and record which roles were included or omitted. A referenced-character plan fails before paid panel work when the selected model lacks identity conditioning.

## Lineage and settlement

`MediaBranchLineagePlanner` creates one assignment and pending Asset per concrete media run. It records reasoning and media model IDs, reference Asset IDs, branch topology, and the final output Asset ID before provider work begins.

Image and video publishers validate final bytes, store the organization-scoped Blob on the preassigned Asset, start rendition processing, attach the API-owned canvas node, publish the completion event, and materialize provenance. Capability strategies do not create separate output Assets.

Sibling matrix failures remain independent. A failed run detaches only its own pending output and rebalances API-owned canvas geometry without overwriting successful siblings.

## Cancellation and cleanup

Every provider and Capability media run receives an `AbortSignal` on the runner. Cancellation stops active providers and pending DAG nodes. The API fences output commits, settles unfinished planned Assets, drains outstanding writes, and releases the conversation lease. The runner drains accepted terminal callbacks so the API can account for completed provider work.

Generated partials and Character Creator panel intermediates use organization-scoped transient Object Store entries. They never appear in durable conversation payloads or final Asset renditions and are deleted at terminal cleanup.

## Related pages

- [Image Generation](../media-generation/IMAGE-GENERATION.md)
- [Video Generation](../media-generation/VIDEO-GENERATION.md)
- [Branch Lineage](../media-generation/BRANCH-LINEAGE.md)
- [Character Creator](../library/CHARACTER-CREATOR.md)
- [Tools, Skills, and Capability Modules](../library/TOOLS-AND-SKILLS.md)
