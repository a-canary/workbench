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

Next steps (wb-dp8 plan): a `package.json` `"pi"` key so `~/.pi/agent/settings.json` lists one package
instead of 12 paths; pin the 6 third-party packages; fold the 7 host roles into Lead/Assistant.

Undo the move: for each file, `cp --remove-destination` it from here back over its vault symlink.
