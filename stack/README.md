# stack/ — the pi agent stack (owner: agents-lead, workbench)

Operator 2026-12-19, card wb-dp8 option A: workbench owns the pi agent stack as one versioned package.
The stack's version is the workbench commit. A bench arm names a role and this sha.

| Folder | Holds | Live path that links here |
|---|---|---|
| `extensions/` | the 7 lead extensions (guards, hooks, logger) | `~/vault/director/leads/extensions/*.ts` → here, and `~/.pi/agent/extensions/*.ts` → those |
| `roles/` | the 7 host pi roles (director, driver, overseer, scout, worker, qa, hitl-assistant) | `~/vault/director/leads/roles/<role>.md` → here, and `~/.pi/agent/roles/<role>.md` → those |

Jailed roles for `bin/worker-sandbox` stay in `../roles/`.

Edit here, in a worktree, and merge; a change is live for every new pi session once master has it.
The controller and other seats file a bead to agents-lead instead of editing.

`package.json` declares both folders under its `pi` key, so one `packages` entry in
`~/.pi/agent/settings.json` replaces the 7 extension paths. `settings.example.json` is what that
file looks like: the stack as one entry, the 6 third-party packages pinned. `check-package.sh`
proves the manifest and that pi loads the stack (`--agent-dir` from a temp copy of the example).
Pi itself loads only `extensions`; `pi.roles` is a declaration for `bin/worker-sandbox`.

Still to do (wb-dp8): fold the 7 host roles into Lead/Assistant.

Undo the move: for each file, `cp --remove-destination` it from here back over its vault symlink.
