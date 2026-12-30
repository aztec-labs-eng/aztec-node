# Looks for private keys and mnemonics in a values file, for check_relayers.sh. The input is the file as JSON, and $text is
# the file as it is, with its comments. Says where it found something, but never what.

# Settings that hold a secret by their name, whatever it looks like. `secrets` has the names of secrets in GCP instead.
def named_secrets:
  if $file == "relay-testing.yaml" then del(.secrets) else . end | paths(strings and . != "") as $path |
  select($path[-1] | tostring | test("(^|_|[a-z])(mnemonic|private_?keys?|auth_?key|password)$"; "i")) |
  "has a value in \($path | map(tostring) | join("."))";

# The addresses of L2 apps look like private keys.
def apps: [.. | objects | to_entries[] | select((.key | endswith("_ALLOWED_APPS")) and (.value | type == "string")) | .value | scan("[0-9a-fA-F]{64}")];

. as $values | [$text, ($values | .. | strings)] as $strings |
[
  ($values | named_secrets),
  (([$strings[] | scan("(?<![0-9a-zA-Z])(?<!sha256:)(?:0x)?([0-9a-fA-F]{64})(?![0-9a-fA-F])")[0]] - ($values | apps))[0] // empty | "has what could be a private key"),
  (select($strings | any(test("(?<![a-z])([a-z]{3,8}[ \t\n]+){11}[a-z]{3,8}(?![a-z])"; "i"))) | "has what could be a mnemonic")
] | unique[] | "\($file) \(.)"
