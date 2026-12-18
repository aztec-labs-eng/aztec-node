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

Work on a checkout of the branch being released (`main`, or a release line such as `v6`), up to date with origin. The
version argument is required, and must equal the version in `.version-manifest.json`: stop and ask if it is missing or
does not.

## Step 2: Prepare each part

The parts are independent of each other. Follow each file in full:

- [changelogs.md](changelogs.md): link every entry to its PR, and give the version its section.
- [standard-contracts.md](standard-contracts.md): make the standard contract versions that the release ships stable.

## Step 3: Report

Leave the changes in the working tree, and give the report that each part asks for.
