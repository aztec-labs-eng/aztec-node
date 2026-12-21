# Changelogs of a stable release

Pending entries are files under `changelog/` (see `changelog/README.md`). This links every entry to its PR, has the
maintainer commit those corrections, and then renders the entries into the root changelogs with
`scripts/changelog release <version>`, which deletes their files. The render is the PR's last commit, so it can be
dropped and regenerated when more entries land; the link corrections are committed before it so that they survive
that.

An entry written in the PR it describes can leave out its PR link, and this adds it. Finding that PR requires judgment:
the commit that wrote an entry is often not the PR the entry describes, because entries are also written in later docs
PRs, in ports, in the PR that created the changelog, or reworded by another PR. Never write or keep a link you have not
checked against the entry.

## Step 1: List the entries

Check them first: `scripts/changelog check` must pass. Then list:

- The pending files: `find changelog -type f ! -path changelog/README.md | sort`. Each holds one entry: a `- **`
  bullet under `changelog/developers/<component>/<section>/`, or a `###` heading under `changelog/operators/`.
- The entries still written straight into the root changelogs, from before `changelog/` existed: under
  `## Unreleased` only, not the example in the Format section and not released sections.
  - `CHANGELOG-DEVELOPERS.md`: each top-level bullet that starts with `- **`.
  - `CHANGELOG-OPERATORS.md`: each `###` heading.

For each entry, note its file (and line, for root entries), its bold sentence or heading, and the PRs it already
links. `scripts/changelog preview` shows the developer section and new operator entries in release order.
The cumulative operator history stays in the root file.

## Step 2: Find the PR each entry describes

The PR to link is the one that made the change the entry describes. Squash-merge subjects end with the PR number,
`fix(pxe): … (#743)`. A PR merged without squashing leaves commits with no number: find the PR from the commit with
`gh pr list --repo aztec-labs-eng/aztec-node --state merged --search <sha>`. Ignore subjects that end with
`(AztecProtocol/aztec-packages#N)`: they come from the history this repository was forked from, and never made a change
listed as pending.

1. Find the commit that wrote the entry. For a pending file, the commit that added it:

   ```bash
   git log --diff-filter=A --format='%h %s' -- <file>
   ```

   For a root entry, the oldest commit that has its text:

   ```bash
   git log -S '<bold sentence or heading>' --reverse --format='%h %s' -- <changelog> | head -1
   ```

   This needs the full history: run `git fetch --unshallow` first in a shallow clone. If that PR's diff also contains
   the change itself, it is the answer. If it touches only changelogs or docs, it is not, and you go on to the next
   step.

2. Find the change from what the entry names, in the code paths it belongs to:

   - Something added: the oldest commit that mentions it,
     `git log -S '<name>' --reverse --format='%h %s' -- <paths> | head -1`.
   - Something removed or renamed: the newest commit that mentions the old name,
     `git log -S '<old name>' -n1 --format='%h %s' -- <paths>`.
   - A changed visibility, signature or default: the newest commit that matches the new form,
     `git log -G '<regex>' -n1 --format='%h %s' -- <paths>`.
   - Behaviour with no single name: search for its terms with `git log --grep` and
     `gh pr list --repo aztec-labs-eng/aztec-node --state merged --search '<terms>'`, then read the candidates.

3. Confirm the candidate with
   `gh pr view <N> --repo aztec-labs-eng/aztec-node --json title,body,mergedAt,baseRefName,headRefName` and
   `gh pr diff <N> --repo aztec-labs-eng/aztec-node`: it is merged, and its diff makes the change the entry describes.

4. A PR whose head branch is `port-<N>-to-<branch>` ports PR `N`'s change from another branch, and its subject does not
   always name `N`: `fix: require Node 24 in package engines (#674)` is the port of #673 to `v6`. Link `N`, as the entry
   on the branch `N` was merged into does. `N` is merged into that branch, and the port into this one. A port adds the
   original pending file unchanged, so the commit that added it on this branch is usually the port.

5. An entry can describe a change made over several PRs. Link each PR whose diff makes part of what the entry says.

When no candidate is confirmed, or two fit equally well, leave the entry without a link and list it in the report with
the candidates, for the maintainer to decide. Do not guess.

## Step 3: Check the links already there

Confirm every PR an entry already links as in Step 2, items 3 to 5. Replace a link that fails with the PR Step 2 finds,
and add the PRs an entry describes but does not link. List each change in the report with its evidence.

## Step 4: Write the links

Edit the pending file in place, or the root entry where it is. A link is
`[#N](https://github.com/aztec-labs-eng/aztec-node/pull/N)`. Several are separated by `, `, oldest first, and the list
is wrapped in parentheses. Change nothing else in the entry, and do not rename or move its file.

- Developer entries: the list goes after the bold sentence's closing `**`. A period that ended the bold sentence moves
  after the list: `**`foo` is renamed `bar`** ([#123](…)). The old name …`.
- Operator entries: the list goes at the end of the heading: `### … ([#123](…))`.

## Step 5: Have the link corrections committed

If links need a decision or corrections need committing, give the maintainer the report of Step 7 so far and ask
them to decide those and commit the corrections. Do not commit them yourself unless the maintainer asks you to. Continue once
`git status --short -- changelog CHANGELOG-DEVELOPERS.md CHANGELOG-OPERATORS.md` is empty: the render refuses to run
otherwise, so that it never deletes an uncommitted file.

## Step 6: Render the entries

From the repository root:

```bash
scripts/changelog release <version>
```

It checks the version against `.version-manifest.json` and every pending file before writing anything. It gives
`CHANGELOG-DEVELOPERS.md` the version's section, with the pending files above the root entries in each section and
empty sections left out, under a new empty `## Unreleased`. It prepends the operator entries under `## Unreleased` of
`CHANGELOG-OPERATORS.md`, where the operator docs in aztec-packages take them from. It deletes the files it rendered,
lists them, and leaves everything uncommitted. If it fails, report its error rather than editing the root changelogs by
hand.

## Step 7: Report

Report what the PR description needs:

- each link added: the entry, the PR, and the commit or diff that shows the change;
- each link corrected: the old and new PR, and why the old one was wrong;
- each entry left without a link, with the candidates you found;
- the files rendered for each audience, as `scripts/changelog release` listed them.

Tell the maintainer to commit the render, with nothing else, as the last commit of the PR. If entries land on the
branch while the PR is in review, the next check of the merge result lists them. Revert the render commit by SHA,
merge the updated branch, give the new entries Steps 2 to 5, render again and commit it. Ports of this PR
to other branches leave out its changelog changes and deleted `changelog/` files: those consume this branch's entries,
and each branch renders its own.
