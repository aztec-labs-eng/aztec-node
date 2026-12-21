# Pending changelog entries

Run the appropriate command from the repo root, then edit the file it creates.

```sh
scripts/changelog new operators store-readers
scripts/changelog new developers pxe breaking wallet-hooks
```

- [Operators](../CHANGELOG-OPERATORS.md#format) use a `###` heading, an explanation and a **Migration** line.
- [Developers](../CHANGELOG-DEVELOPERS.md#format) use one `- **…**` bullet. Indent further paragraphs and code blocks by two spaces. Run `scripts/changelog --help` for components and sections.

Keep the timestamped name when editing or porting. Delete the file if the change is reverted before release.

Run `scripts/changelog check` to validate entries and `scripts/changelog preview` to read them in release order. The [stable release PR](../RELEASES.md) folds them into the root changelogs and removes the files.
