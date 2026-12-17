---
name: repin-standard-contract
description: Re-pin standard contracts (HandshakeRegistry, AuthRegistry, ...) from the current sources, which moves them to new addresses, and keep the versions that stable releases shipped supported. Use when a change to a standard contract, or to something compiled into one, has to reach the deployed contract. Ask the user to approve the re-pin first.
argument-hint: "<contract> [<contract> ...]"
---

# Re-pin standard contracts

For an agent whose change to a standard contract, or to something compiled into one, has to reach the deployed contract.
The agent proposes the re-pin and runs it, and the user approves it. Read "Pinned standard contracts" in
`noir-projects/noir-contracts/README.md` first: it explains what a re-pin does, and what happens to the version it
replaces.

## Usage

```
/repin-standard-contract HandshakeRegistry
```

Leave every change in the working tree.

## Approval

Change nothing until the user has approved re-pinning each contract by name. A user who runs this skill with the names
has approved those. Otherwise ask, and say for each contract:

- what change has to reach it, and what does not work if it stays pinned;
- its version in `noir-projects/noir-contracts/standard_contracts.json`, and what happens to it: a stable one is
  deprecated and stays supported, and an `unstable` one is dropped, so contracts compiled with it stop working;
- that it moves to a new address, which contracts compiled from then on call.

An approval covers one re-pin of the contracts it names. Ask again for any other contract that turns out to need one, or
to re-pin the same one after another change.

## Step 1: Check the version being replaced

Look up each contract in `standard_contracts.json`. If its version is the one in `.version-manifest.json`, check that it
was released:

```bash
git ls-remote --tags origin 'refs/tags/v<version>'
```

If there is no such tag, the release was prepared but never cut, so nothing uses that version of the contract. Set it
back to `unstable`, or the next step deprecates it.

## Step 2: Pin

```bash
noir-projects/noir-contracts/bootstrap.sh pin-standard-build <contract> ...
```

It prints whether each contract's previous version was kept as deprecated, and leaves a contract that has not changed as
it was.

A contract is compiled with the addresses of the standard contracts it calls: `HandshakeRegistry` calls
`PostQuantumPublicKeyRegistry`. If one of those has to move too, re-pin and regenerate it first, with Steps 2 and 3,
then the one that calls it.

## Step 3: Regenerate what derives from the artifacts

Run `make yarn-project` from the repository root. It rewrites the generated files in
`yarn-project/standard-contracts/src/` and `standard_addresses.nr`, stops with a "Standard contract addresses have
changed" error, and prints how to rebuild. Follow that.

Check the list of changes it prints: only the `unstable` version of the contracts you re-pinned is added or changes, and
every other version keeps its address. A deprecated version needs no more than this, since the code that supports
standard contracts already covers every version there is.

## Step 4: Update what depends on the contract's interface

- **The utility functions that any contract may call**, `PREAUTHORIZED_UTILITY_CALLS` in
  `pxe/src/contract_function_simulator/oracle/utility_execution_oracle.ts`. Add those that Aztec.nr calls in the new
  version, and keep the ones that only earlier versions have. A function is only added there if no contract can learn
  anything from it that it should not: say why in its comment, and ask if that is not clear.
- **The gas of the functions allowed in a transaction's setup phase**, in
  `p2p/src/msg_validators/tx_validator/allowed_public_setup.ts`, if `AuthRegistry` was re-pinned. Its test measures
  every version, and fails if one uses a different amount. That version then needs its own.
- **The code that calls the latest version**, which `git grep LatestStandardContractAddress` finds. Code that acts for a
  user whose contract may call an earlier version lets its caller pass the version, and uses the latest only if none is
  passed, as the public authwits in `aztec.js/src/utils/authwit.ts` and the key registration in
  `aztec.js/src/utils/post_quantum_public_key.ts` do. Their callers that pass none, such as the public fee payment in
  `aztec.js/src/fee/public_fee_payment_method.ts` and `aztec-wallet authorize-action`, then use the new version. The
  first time the re-pinned contract gets a second version, ask whether each of those should let its user choose.

## Step 5: Test

- `yarn build`, and the tests of `@aztec-labs/standard-contracts`, `@aztec-labs/cli-wallet`, `@aztec-labs/pxe` and every
  package changed. If `AuthRegistry` was re-pinned, also those of `@aztec-labs/p2p`.
- The re-pinned contract's own Noir tests.
- If a version was deprecated, an end-to-end test that uses it, with the contracts of the release that shipped it, as
  `yarn-project/end-to-end/README.md` describes for `CONTRACT_ARTIFACTS_VERSION`. A release whose tarball is not on this
  branch may have it on its own release line.

## Step 6: Changelog and report

Add the changelog entries that the root `CLAUDE.md` asks for. Report each contract's old and new address, what was
deprecated, what changed in Step 4, and the tests run.
