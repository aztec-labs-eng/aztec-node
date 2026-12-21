# aztec-node

All paths below are relative to the git root. When working inside a component, also read that component's `CLAUDE.md` — each is self-contained and covers its own build, style, and test conventions.

<components>
`yarn-project/` is the TypeScript monorepo containing the node, client SDK (`aztec.js`), PXE/wallet, sequencer, prover, p2p stack, and tooling — the main entrypoint for most day-to-day work; see `yarn-project/CLAUDE.md`.

`noir-projects/` holds the contract libraries written in Noir; see `noir-projects/aztec-nr/CLAUDE.md`.

`spartan/` holds Kubernetes deployment infrastructure (Helm charts + Terraform); see `spartan/CLAUDE.md`. `ci3/` contains CI infrastructure scripts.
</components>

<build_system>
From the git root, use `make <target>`: `make fast` builds everything needed for development, and `make yarn-project` runs the full TS build chain. For individual components, run `./bootstrap.sh` inside each directory.

When a change spans multiple components, rebuild in dependency order: first `noir-projects/` to compile contracts, then `yarn-project/` with `./bootstrap.sh` from inside `yarn-project/` (not the git root). `yarn build` only recompiles TypeScript: it skips the code generation bootstrap runs, so generated inputs such as `yarn-project/constants/src/constants.gen.ts` stay stale and surface as type errors about missing members. Barretenberg is not built from this repo: the `bb` binaries come pre-built via `labs-aztec-toolchain`, and the `@aztec-foundation/bb.js` (and related) npm packages are consumed as published releases pinned in `yarn-project/package.json` resolutions.

The noir-projects build scripts default `$NARGO` to `labs-aztec-toolchain/bin/nargo`, which is provisioned from the versions pinned in `labs-aztec-toolchain/bootstrap.sh`. Do not override it with a globally installed nargo — version mismatches produce opaque bytecode failures in downstream components.
</build_system>

<git_workflow>

<base_branch>
The default branch and standard PR base is `main`. If a PR is already open, its base is authoritative:

```bash
gh pr view --json baseRefName -q '.baseRefName'
```

Port PRs (branches named `port-<PR>-to-<target>`) target the port's target branch rather than `main`. Never present internal branch names, or `spartan` (the deployment infrastructure in `spartan/`), to a user as something to install or migrate to — releases are version tags (e.g. v5) and networks are named (e.g. testnet).

Use the base in `git diff origin/<base>...HEAD` and `git log origin/<base>..HEAD`. Always `git fetch` before creating branches so the base is not stale.
</base_branch>

<operator_changelog>
`CHANGELOG-OPERATORS.md` records the changes node operators have to act on or will notice: CLI flags, environment variables, changed defaults, keystore and Helm values, node RPC methods, artifact locations, and behaviour visible in their logs, metrics or sync. A PR that changes one of those adds an entry; a PR that does not, adds nothing. The entry is a file of its own, created with `scripts/changelog new operators <slug>` and then edited (see `changelog/README.md`), never a direct edit of `CHANGELOG-OPERATORS.md`, which only the stable release PR writes. That file is the only place the entry goes — do not also edit the published changelog in aztec-packages, which is written from these entries at release time.

Every release line carries its own copy of `changelog/` on its own branch (`main` ships as v7, `v6` ships the 6.x line), and a PR adds entries only to the branch it targets — the base established in `<base_branch>`. Never open a second PR against another branch to mirror an entry there. Several worktrees of this repo sit side by side and the paths are the same in all of them, so confirm the branch of the worktree you are editing, not just the path.

A port PR (`port-<PR>-to-<target>`) carries the original entry file unchanged in its cherry-pick, even if the source branch has released it since, so the port needs no separate changelog edit. If the cherry-pick instead brings an entry added straight to the source's root changelog (from before `changelog/` existed), move that entry into a new file on the target rather than dropping it — a change that ships on two release lines is news to the operators of both. A port of a stable release PR leaves out its changelog edits and deleted entry files: those consume the source branch's entries, not the target's.
</operator_changelog>

<developer_changelog>
`CHANGELOG-DEVELOPERS.md` records the changes contract, app and wallet developers have to act on or will notice in Aztec.nr, the PXE, Aztec.js and the CLI: public APIs and types, the behaviour of the PXE and its hooks, and the `aztec` and `aztec-wallet` commands. A PR that changes one of those adds an entry with `scripts/changelog new developers <component> <section> <slug>`, choosing the component and section the file's Format section describes; a PR that does not, adds nothing.

It follows the same rules as `<operator_changelog>`: a PR adds entry files only on the branch it targets, never edits the root file directly, and a port carries its entry files in the cherry-pick.
</developer_changelog>

<worktrees>
`ci3/` is a git submodule, and `git worktree add` leaves it empty. Run `git submodule update --init ci3` in every new worktree before using any `bootstrap.sh` (including `yarn format` and `yarn lint`). Without it they fail with a misleading `syntax error near unexpected token '('`, because the extglob setup in `ci3` never loads.
</worktrees>

<commits_and_prs>
Follow Conventional Commits: `fix:`, `feat:`, `chore:`, `refactor:`, `docs:`, `test:`. During development just create normal commits — do not amend unless explicitly asked.
</commits_and_prs>

<git_staging>
When staging files, prefer `git add -u` or name specific files rather than `git add -A` or `git add .`. The aggregate flags will pick up unrelated untracked working directories (e.g. personal scratch projects at the repo root) and quietly stage them. Subagents must always name specific files in `git add` — never `-u`, `-A`, or `.` — because they lack the main conversation's context for judging which changes belong to the current task.
</git_staging>

<lockfile_discipline>
Never bulk-update lockfiles (`Cargo.lock`, `yarn.lock`). Use targeted updates only: `cargo update --precise <version> --package <name>` for Rust, and `yarn up <package>@<version>` in the relevant workspace for TypeScript. Bulk updates drag in unrelated transitive changes that make review impossible and frequently break reproducibility.
</lockfile_discipline>

<standard_contract_repin>
Never run `noir-projects/noir-contracts/bootstrap.sh pin-standard-build` on your own initiative. The pin exists so ordinary source or bytecode changes do NOT move the standard contracts' canonical addresses, and CI does not fail when the bytecode drifts. A re-pin is a deliberate redeploy decision for a human to make: if a change seems to need one, leave the pin, rebuild against it, and ask. See the "Pinned standard contracts" section of `noir-projects/noir-contracts/README.md` for why re-pinning is breaking.
</standard_contract_repin>

</git_workflow>

<code_formatting>
Each language's formatter is documented in the relevant subdir `CLAUDE.md` — TypeScript conventions live in `yarn-project/CLAUDE.md` and Noir in `noir-projects/aztec-nr/CLAUDE.md`. A post-edit hook runs the appropriate formatter automatically, so there is normally no need to invoke one by hand.
</code_formatting>

<red_green_testing>
When fixing a bug, CI failure, or regression, follow red/green. First, write or run a test that demonstrates the failure and show that it fails — this proves both the problem is understood and that there is a reliable way to detect it. Then make the fix and rerun the same test to show it passes. The same pattern applies to refactors: run existing tests to establish a baseline before changing code. If a failing test is not feasible (non-deterministic behavior, infra not available locally, etc.), say so explicitly rather than skipping the step silently.
</red_green_testing>

<test_failure_skepticism>
When a test fails, assume your changes caused it until proven otherwise. Pre-existing test failures are rare in this repo; the default hypothesis is that the current change introduced the regression, not that the test was already broken. Investigate the failure against your diff before concluding it is unrelated.
</test_failure_skepticism>

<unexpected_file_changes>
If a file contains changes you did not make (e.g. formatting diffs, new imports, reorganized code), assume a post-edit hook, the user, or another agent made them deliberately. Do not revert, "clean up," or overwrite those changes. If the changes conflict with your work, ask the user rather than silently discarding them.
</unexpected_file_changes>

<test_behavior_not_mocks>
Tests should validate behavior, not mock call-count. Prefer `expect(result).toEqual(...)` over `expect(spy).toHaveBeenCalledWith(...)` unless call-count is literally the behavior under test. Mock-counting tests pin the implementation and make every unrelated refactor look like a regression.
</test_behavior_not_mocks>

<test_behavior_not_constants>
Tests should survive implementation changes that preserve behavior. Tests should change much less often than the code they test. If test code churn approaches implementation churn, reassess whether the test is useful.

Do not write tests whose expected values merely repeat hard-coded flags, constants, or configuration from the implementation. Test the observable behavior those values control. Assert exact values only when they are independently required by the intended behavior or an external contract. If changing an implementation value requires changing the corresponding assertion without any behavior becoming incorrect, the test provides no useful protection.
</test_behavior_not_constants>

<reuse_before_writing>
Before writing a new helper, utility, or component, search for an existing one with Grep or Glob. Reuse or refactor to a shared module; do not introduce a parallel implementation.
</reuse_before_writing>

<agent_and_workflow_restraint>
Do the work in this session by default. Do not spawn parallel subagents (the Agent/Task tool) or launch dynamic workflows (the Workflow tool) unless the user explicitly asks for it. Each extra agent multiplies token spend — roughly 2x for one helper and far more when a request fans out to many — and the user cannot see the fan-out coming or stop it; a single prompt that quietly started ~30 agents has exhausted an operator's budget. Searching the codebase, summarizing, researching, and ordinary multi-file edits are inline work: run the tool calls yourself. Reach for a subagent only when the user requested orchestration, or when one clearly-scoped read-heavy helper genuinely needs isolation from the main context — prefer a single agent over many, and never start a dynamic workflow by default. If a task would benefit from parallel agents but the user has not asked, either do it directly or describe the multi-agent option and ask before spending the budget.
</agent_and_workflow_restraint>

<preserve_todos>
Preserve existing `// TODO`, `// TODO(name)`, and `// NOTE:` comments unless the current task is to resolve them. A "tidy up" refactor that deletes another author's deferred-work markers destroys context that is not recoverable from git history.

During cleanup or review passes, do not delete useful explanatory comments merely to reduce diff size. Remove or rewrite a comment only when it is incorrect, obsolete, noise, or directly resolved by the current task.
</preserve_todos>

<bash_hygiene>
Never append `; echo "EXIT: $?"` or similar exit-code suffixes to any command. The Bash tool already reports exit codes directly; adding these suffixes is redundant and causes unnecessary permission prompts.
</bash_hygiene>

<do_not_edit>
Never edit vendored submodules (all paths listed in `.gitmodules`) or files that contain a `DO NOT EDIT` / `generated` header. Edit the upstream source or the generator input and regenerate. CI enforces this — hand edits to generated files will be overwritten or rejected.
</do_not_edit>

<editorial_test>
Before adding a line to any `CLAUDE.md` file: answer in one sentence what specific wrong action the line would have prevented in a past session. If no such action exists, do not add the line. General knowledge, motivation, and historical rationale do not qualify — those belong in commit messages or subdirectory READMEs. This rule applies equally to every `CLAUDE.md` in the tree.
</editorial_test>

<writing_comments>
Default to writing no inline comments. Add one only when the *why* is non-obvious: a hidden constraint, a subtle invariant, a workaround for a specific bug, or behavior that would surprise a reader. If removing the comment would not confuse a future reader, do not write it.

Do write jsdoc, rustdoc, or natspec comments for documenting public methods.

Do not explain *what* the code does — well-named identifiers cover that. Comments of the form `// increment counter` / `// loop over peers` / `// return early on error` are noise and should be deleted rather than added.

Do not reference the current task, PR, caller, or author (`// used by X`, `// fix for issue #123`, `// AI-generated`), and do not add banner-style section comments (`// ===== HELPERS =====`). Both rot the moment the surrounding code is moved.

Keep comments self-contained: whatever a comment points to must be understandable from the repo alone. Likewise do not reference an implementation plan that lives outside the repo (`// this fixes item 4`, `// tackles section C`) — describe the actual constraint or behavior instead.
</writing_comments>

<jargon>
Avoid recurring AI-isms in chat replies, PR descriptions, commit messages, code comments, and docs. Substitutes:

- **"load bearing"** → *important*, *critical*, *required*, or describe the actual dependency (e.g. "the scheduler relies on this invariant").
- **"seam"** (for an interaction point or boundary) → *interface*, *boundary*, *call site*, *integration point*.
- **"north star"** → *goal*, *main goal*, *objective*.
- **"sharpening"** (for adding detail or refining wording) → *clarifying*, *adding detail*, *tightening*, *refining*.
- **"You're absolutely right"** and effusive agreement openers (*"Great catch!"*, *"Excellent point!"*) → never lead a reply with these. A short acknowledgement (*"Right — …"*, *"Agreed."*) is fine, and a closing *"you're right"* at the end of a long reply is acceptable when warranted. Lead with substance, not validation.
</jargon>

<attribution>
Attribute work to the git author, not to Claude. Do not add `Co-Authored-By: Claude` trailers or `Generated with Claude Code` in PR descriptions. The git author (from `git config user.name`) is the author of record.
</attribution>
