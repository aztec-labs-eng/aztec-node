# Pending changelog entries

Each change that the [developer changelog](../CHANGELOG-DEVELOPERS.md) or the [operator changelog](../CHANGELOG-OPERATORS.md) needs gets a file of its own here, so that PRs and ports never edit the same lines. Those files say which changes need an entry and how to write it. The stable release PR moves the entries into them and deletes the files.

## Writing an entry

From the repository root, create the file, then edit it:

```sh
scripts/changelog new operators store-readers
scripts/changelog new developers pxe breaking wallet-hooks
```

```text
changelog/operators/20261214T170458Z-store-readers.md
changelog/developers/pxe/breaking/20261214T170459Z-wallet-hooks.md
```

The directory says who reads the entry and, for developers, the component (`aztec-nr`, `pxe`, `aztec-js`, `cli`) and section (`features`, `breaking`, `deprecations`, `fixes`). The name starts with the time the file was created, which orders the entries in the release, newest first; leave it as it is. The file holds exactly what readers will see:

- an operator entry is one `###` heading, the explanation and a **Migration** line;
- a developer entry is one `- **…**` bullet, its further paragraphs and code blocks indented by two spaces.

A PR can add several files, such as one for each audience when they act differently. A correction edits the file; a revert before the release deletes it. A port cherry-picks the file unchanged, even if the source branch has released it since: each branch renders its own copy.

## Checking

`scripts/changelog preview` prints what the next stable release adds to each changelog, without changing anything (`preview developers` or `preview operators` for one). PR CI runs `scripts/changelog check --base HEAD^1` on the merge result. It rejects misplaced or malformed files and warns about direct additions to the root changelogs while the helper rolls out to other branches.

## Releasing

`scripts/changelog release <version>` renders every pending entry and deletes its file, as part of the [`prepare-release`](../.claude/skills/prepare-release/SKILL.md) skill. The stable release tag workflow refuses a commit that still has files here, other than this one.
