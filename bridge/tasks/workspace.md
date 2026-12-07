# workspace: files, git, projects and terminals served by the bridge itself

Read `tasks/_wave2-common.md` first.

## Goal
Daisy Bloom's workspace features work against the bridge with no OpenCode server: opening a project folder, the file tree and file preview, file search, branch and diff views, worktrees, and a terminal tab.

## You own
`src/local/**`, `src/routes/workspace.ts`, and their tests. Pi is not involved in this unit.

## Build
The endpoints Daisy Bloom uses in the `project` and `workspace` scenarios of `contract/endpoints.md`: location and project, `fs` (list, read, find), `vcs` (info, status, branch, diff), worktree, shell config, and `pty` including its connect step. Use the recordings for exact shapes.

- Opening a project is a plain `GET /api/location` with a new directory; it registers the project and emits the events the `project` scenario shows.
- The terminal Daisy Bloom used is the persistent-terminal route set plus a ticketed WebSocket, advertised by `capabilities.persistentPty` in `/api/info` (you may edit that one field in `src/server.ts`). Check what Daisy Bloom does when the capability is off, and implement whichever terminal path is smaller.
- Git through the `git` executable with argument arrays.
- File reads must stay inside the requested project directory after resolving symlinks.
- For the terminal, choose a PTY approach that also works on macOS and Windows, and record the choice and why in your report.
- Emit the events Daisy Bloom expects from these features (for example branch and filesystem changes) through the event bus where the recordings show them.

## Ports and launch
Sidecar port `3084`, as in `tasks/core.md`, with `RUNE_DIRS_ROOT=/tmp/daisy-bloom-workspace`. Use a scratch git repo under `/tmp/daisy-bloom-workspace` as the project. The `session` unit also uses port `3084`: check the port is free before a live run, and wait when it is taken.

## Done when
- Screenshots you looked at show, in Daisy Bloom: the scratch project open with its file tree, a file preview, a diff of an uncommitted change, and a terminal tab that ran a command.
- Tests cover each endpoint against a temp git repo, including a path-escape attempt on file read.
- Each endpoint in the two scenarios is `served`, or listed in your report as left at `501` with the reason.
