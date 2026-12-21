---
name: prepare-release
description: Prepare the PR that a stable release is cut from - finish the changelogs (PR links, and the version's section in the developer one) and make the standard contract versions that the release ships stable. Use when preparing a stable release or its changelogs.
argument-hint: "<version>"
---

# Prepare a stable release

Makes the changes that a branch needs before a stable release is cut from it. It does not create the tag.

## Usage

```
/prepare-release 7.0.0
```

## Step 1: Check the branch

Work on a new branch for the PR, started from the branch being released (`main`, or a release line such as `v6`),
up to date with origin. The version argument is required, and must equal the version in `.version-manifest.json`: stop
and ask if it is missing or does not.

## Step 2: Prepare each part

Follow each file in full, the standard contracts first:

- [standard-contracts.md](standard-contracts.md): make the standard contract versions that the release ships stable.
- [changelogs.md](changelogs.md): link every entry to its PR, and render the pending entries into the changelogs. It
  pauses for the maintainer to commit the link corrections, which can share a commit with the standard contract
  changes, because the render has to be the last commit.

## Step 3: Report

Leave the changes in the working tree, and give the report that each part asks for. Commit nothing unless the
maintainer asks you to.
