# agentcue

Visual feedback bridge that lets a developer pick DOM elements on a rendered web page and stream structured UI edit requests to any coding agent through a shared local daemon, MCP server, and Agent Skill.

## Language

**Pin**:
A single selected DOM element on the rendered page paired with a short user note describing the desired change and its live status (`pending`, `acknowledged`, `resolved`, `dismissed`).
_Avoid_: Annotation, comment, marker, issue

**Cue**:
A batch of one or more Pins submitted together from the browser to the local daemon for an agent to consume and resolve.
_Avoid_: Task, payload, ticket, submission

**Cue Daemon**:
The shared local HTTP/SSE/MCP background server (default `http://127.0.0.1:4318`) that persists Cues, groups them by page origin / project root, and syncs live status between the browser and coding agents.
_Avoid_: Bridge runner, CLI spawner, backend worker

**Pick Mode**:
The active browser inspection state in which pointer interactions select DOM elements to create or edit Pins instead of triggering the host page's own events.
_Avoid_: Inspect mode, edit mode, select mode
