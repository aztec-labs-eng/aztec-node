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

Branch from the current tip of the line being released (`main` or `v6`). Stop and ask if the version
argument is missing or differs from `.version-manifest.json`.

## Step 2: Prepare each part

1. [Prepare the standard contract versions](standard-contracts.md).
2. [Check PR links and generate the changelogs](changelogs.md).

## Step 3: Report

Leave the changes in the working tree, and give the report that each part asks for.
