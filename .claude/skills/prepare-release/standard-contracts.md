# Standard contracts of a stable release

A stable release makes the `unstable` version of each standard contract stable, under the release's own version, as
"Versions" in `noir-projects/noir-contracts/README.md` describes. No artifact or address changes.

## Step 1: Name the versions after the release

`noir-projects/noir-contracts/standard_contracts.json` maps each pinned artifact to its version. If none is `unstable`,
report that and skip the rest. Otherwise, from the repository root:

```bash
versions=noir-projects/noir-contracts/standard_contracts.json
updated=$(jq --arg version <version> 'map_values(if . == "unstable" then $version else . end)' $versions) &&
  echo "$updated" > $versions
```

## Step 2: Regenerate what derives from them

In a built checkout (`make yarn-project`), run from `yarn-project`:

```bash
yarn workspace @aztec-labs/standard-contracts generate
```

It rewrites the generated files in `standard-contracts/src/`, lists the versions it added and removed, and fails with
"Standard contract data has changed". Check that each version it added has the address of the `unstable` one it removed,
and that nothing else changed: stop and report if anything did. Then run it again, and it passes.

## Step 3: Report

List each version that the release makes stable. The other branches need it too, so say that the PR has to be ported to
them, as "Versions" in `noir-projects/noir-contracts/README.md` describes, without its changelog changes and deleted
`changelog/` files.
