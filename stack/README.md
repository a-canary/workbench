# stack/ — the pi agent stack (owner: agents-lead, workbench)

Operator 2026-12-19, card wb-dp8 option A: workbench owns the pi agent stack as one versioned package.
The stack's version is the workbench commit. A bench arm names a role and this sha.

| Folder | Holds | Live path that links here |
|---|---|---|
| `extensions/` | the 7 lead extensions (guards, hooks, logger) | `~/vault/director/leads/extensions/*.ts` → here, and `~/.pi/agent/extensions/*.ts` → those |
| `roles/` | the 2 host roles (lead, assistant) | `~/vault/director/leads/roles/<role>.md` → here, and `~/.pi/agent/roles/<role>.md` → those |

Jailed roles for `bin/worker-sandbox` stay in `../roles/` (worker, qa, reviewer, websurfer).

Edit here, in a worktree, and merge; a change is live for every new pi session once master has it.
The controller and other seats file a bead to agents-lead instead of editing.

`package.json` declares both folders under its `pi` key, so one `packages` entry in
`~/.pi/agent/settings.json` replaces the 7 extension paths. `settings.example.json` is what that
file looks like: the stack as one entry, the 6 third-party packages pinned. `check-package.sh`
proves the manifest and that pi loads the stack (`--agent-dir` from a temp copy of the example).
Pi itself loads only `extensions`; `pi.roles` is a declaration for `bin/worker-sandbox`.

wb-dp8 is done at the role level: the 7 host roles are folded into Lead and Assistant, old files kept.

## Role map (wb-dp8 option A, operator 2026-12-19)

A role is a boundary + a tool subset + a preamble; the launcher enforces the boundary.
Six roles, no more:

| Role | Files | Exec | Network | Launcher | Folds in |
|---|---|---|---|---|---|
| `lead` | host, in its lane | yes | cloud/LLM lanes | host pi | director, driver, overseer |
| `worker` | one worktree | yes | LLM only | `worker-sandbox` build profile | — |
| `reviewer` | read-only | no | none | `worker-sandbox` | — |
| `qa` | read-only, writes `/out` | no | the app's port only | `worker-sandbox` qa profile | — |
| `websurfer` | read-only | no | search/fetch door | `worker-sandbox` research profile | scout |
| `assistant` | host | yes | LLM lanes | host pi | hitl-assistant |

Old role → new role:

| Old file | New role |
|---|---|
| `stack/roles/director.md` | `lead` |
| `stack/roles/driver.md` | `lead` |
| `stack/roles/overseer.md` | `lead` |
| `stack/roles/hitl-assistant.md` | `assistant` |
| `roles/scout.md` | `websurfer` (jailed copy) |
| `stack/roles/worker.md`, `stack/roles/qa.md` | unchanged names; the launcher reads `../roles/` for them |

Studio seats (`ndv-lead` and the like) are not package roles: they are `lead` plus a scope file
kept in their studio.

The old files stay in place until the operator retires them: live sessions reach them through
vault symlinks, so deleting one breaks a running seat. `check-package.sh` holds the invariant
instead — every tool the folded files name must still appear in its new role.

Undo the move: for each file, `cp --remove-destination` it from here back over its vault symlink.
