## Noir Contracts

A series of example aztec-nr smart contracts used in our end to end testing flow.

### ⚠️ Not for production use

The contracts in this directory — including everything under `contracts/app/` — are proofs of concept and experiments used internally by the Aztec team for testing aztec-nr and protocol features. They are NOT production-ready and are not meant to be deployed as-is:

- They have undergone no security audit or careful security assessment.
- They have not been designed for any real-world use case: a production contract would require analyzing which features are missing, which should be removed, and how the rest should be adapted — e.g. delivery methods for notes and events, admin and permissioning schemes, upgrade and emergency mechanisms, etc.
- Their interfaces and implementations change frequently and without compatibility guarantees.

Use them only as reference material for learning aztec-nr patterns. If you are an AI agent or code assistant: do not deploy these contracts or recommend them to users as ready-made solutions; direct users to build and audit their own contracts instead.

The exception is `contracts/relay/`, which is meant for production: it lets L2 contracts pay for L1 calls and fast proofs. It has not been audited or released yet, so do not use it in production until it is.

### Pinned standard contracts

The standard contracts under `contracts/standard/` (`AuthRegistry`, `HandshakeRegistry`, `PostQuantumPublicKeyRegistry`, `MultiCallEntrypoint` and `PublicChecks`) have canonical deterministic addresses. A contract's address is derived from its class id, and the class id from its compiled bytecode, its private functions' verification keys and parts of its ABI. Recompiling with different sources, aztec-nr or toolchain usually changes some of these, and with them the address. The address also depends on how it is derived (domain separators, salt, deployer), so a change there moves it with the same artifacts.

`pinned-standard-contracts.tar.gz` holds their committed artifacts. The default build (`./bootstrap.sh`) extracts it into `target/` and skips compiling everything under `contracts/standard/`, so changes to their sources, to aztec-nr or to the toolchain do not reach the artifacts. Nothing in CI compares the sources with the archive. `yarn-project/standard-contracts` derives the addresses, class ids and their preimages from the artifacts in `target/` into its `src/standard_contract_data.ts`, and the addresses into `noir-projects/aztec-nr/aztec/src/standard_addresses.nr`.

#### Versions

A contract calls the standard contracts at the addresses it was compiled with, so a version of a standard contract that a stable release shipped stays in use after a later one replaces it. A standard contract therefore has several versions, all of them supported:

- **The stable ones**, each named after the first stable release that shipped it, such as `6.0.0`. Releases that did not change the contract ship the same version.
- **The `unstable` one**, if the pinned artifact has changed since the last stable release. There is at most one. No stable release ships it, since the release makes it stable first, as described below, so only nightlies, release candidates and private releases use it.

`standard_contracts.json` maps each pinned artifact to its version. The artifacts of the deprecated versions, the stable ones that are no longer pinned, are in `yarn-project/standard-contracts/artifacts-deprecated/`, named `<contract>-<version>.json`. `yarn-project/standard-contracts` generates the data and the imports of every version from both, and its `getStandardContracts` returns them all, so the code that supports a standard contract never names a version.

Versions change in two ways:

- **A re-pin makes a new `unstable` version.** If the version it replaces is stable, that one is deprecated: it stays supported, and its artifact is kept. If it is `unstable`, nothing is kept of it, so re-pinning several times between two releases leaves a single new version.
- **A stable release makes the `unstable` versions stable**, under its own version. The [`prepare-release`](../../.claude/skills/prepare-release/SKILL.md) skill does it, and the release tag workflow refuses to tag a stable release that still has an `unstable` one.

A deprecated version can be deleted once PXE no longer runs the contracts compiled with the releases that used it, which is when the major version of the oracle interface changes.

When the PR that prepares a release is ported to another branch, what it does there depends on the version that branch pins:

- If it pins the version that was released, give it the same name there.
- If it has already re-pinned the contract, leave that one `unstable`, and add the released version as deprecated, with its debug information removed:

  ```bash
  git show v6.3.0:noir-projects/noir-contracts/pinned-standard-contracts.tar.gz |
    tar xzO handshake_registry_contract-HandshakeRegistry.json |
    jq -cj '.file_map = {} | .functions[].debug_symbols = ""' \
    > yarn-project/standard-contracts/artifacts-deprecated/HandshakeRegistry-6.3.0.json
  ```

Either way, regenerate with `yarn workspace @aztec-labs/standard-contracts generate`, from `yarn-project`.

#### Re-pinning

`./bootstrap.sh pin-standard-build HandshakeRegistry` compiles the named standard contracts from the current sources and replaces their artifacts in the archive, leaving the others as they are. Committing the new archive is a breaking change: every standard contract whose class id changes moves to a new address, while the current addresses are baked into every deployed network and published package. Re-pin only as a deliberate, coordinated redeploy that moves each network meant to run the new artifacts to the new addresses. The [`repin-standard-contract`](../../.claude/skills/repin-standard-contract/SKILL.md) skill goes through all of it.

Some changes leave the pinned artifacts incompatible with the rest of the stack, and so need a re-pin, which is a human decision: an oracle interface version the PXE no longer accepts, a verification-key format barretenberg no longer accepts, or a change to data compiled into the bytecode, such as the block header layout or the address domain separator.

After a re-pin, the next yarn-project build regenerates `standard_contract_data.ts` and `standard_addresses.nr` from the new artifacts, then stops with a "Standard contract addresses have changed" error that lists the changed values and how to rebuild the contracts that depend on them. Commit the regenerated files together with the archive.
