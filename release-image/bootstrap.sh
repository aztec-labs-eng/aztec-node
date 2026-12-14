#!/usr/bin/env bash
"$(git rev-parse --show-toplevel)/bootstrap.sh" init || exit 1
source $(git rev-parse --show-toplevel)/ci3/source_bootstrap

hash=$(hash_str $(cache_content_hash ^release-image/Dockerfile ^release-image/Dockerfile.base.dockerignore ^release-image/Dockerfile.dockerignore ^build-images/src/Dockerfile ^labs-aztec-toolchain/bootstrap.sh ^yarn-project/yarn.lock) "$BUILD_IMAGE")

function prepare_crs {
  echo_header "prepare crs for prover-agent image"
  local crs_src=${CRS_PATH:-$HOME/.bb-crs}

  if [ ! -f "$crs_src/bn254_g1_compressed.dat" ] || [ ! -f "$crs_src/grumpkin_g1_v2.flat.dat" ]; then
    # this assumes we pull the required number of points for proving the biggest circuit
    echo "CRS not found at $crs_src, downloading..."
    $root/release-image/download_bb_crs.sh
    crs_src=$HOME/.bb-crs
  fi

  mkdir -p crs
  cp "$crs_src/bn254_g1_compressed.dat" crs/
  cp "$crs_src/bn254_g2.dat" crs/
  cp "$crs_src/grumpkin_g1_v2.flat.dat" crs/
  # Normalize timestamps so COPY --link produces an identical layer across builds
  for f in crs/*; do touch -t 197001010000 "$f"; done
  echo "CRS files staged in crs/ ($(du -sh crs | cut -f1))"
}
export -f prepare_crs

function build_prover_agent_image {
  set -euo pipefail
  local tag=$(git rev-parse HEAD)

  if ! docker image inspect azteclabs/aztec:$tag &>/dev/null; then
    echo "Base image azteclabs/aztec:$tag not found. Run 'release-image/bootstrap.sh' first."
    exit 1
  fi

  prepare_crs
  echo_header "build prover-agent image"
  docker build -f Dockerfile.prover-agent --build-arg AZTEC_IMAGE_TAG=$tag \
    -t azteclabs/aztec-prover-agent:$tag .
  docker tag azteclabs/aztec-prover-agent:$tag azteclabs/aztec-prover-agent:latest
}
export -f build_prover_agent_image

# Check the runtime binaries so a missing one fails the build rather than the container. Symlinks
# are rejected too, since docker copies the link and not its target: even one that resolves here
# would dangle in the image (build_monorepo provisions bin/ as symlinks).
function check_toolchain_binaries {
  local binary path
  local -a binaries=(bb-avm noir-execute)
  if [ -n "${BB_BOOSTED_URL:-}" ] || [ -e "$root/labs-aztec-toolchain/bin/bb-boosted" ] || [ -L "$root/labs-aztec-toolchain/bin/bb-boosted" ]; then
    binaries+=(bb-boosted)
  fi
  for binary in "${binaries[@]}"; do
    path=$root/labs-aztec-toolchain/bin/$binary
    if [ -L "$path" ]; then
      echo "labs-aztec-toolchain/bin/$binary is a symlink and would dangle in the image. Run labs-aztec-toolchain/bootstrap.sh first."
      exit 1
    fi
    if [ ! -f "$path" ] || [ ! -x "$path" ]; then
      echo "Missing or not executable: labs-aztec-toolchain/bin/$binary. Run labs-aztec-toolchain/bootstrap.sh first."
      exit 1
    fi
  done
}
export -f check_toolchain_binaries

function build_image {
  set -euo pipefail
  cd ..
  check_toolchain_binaries
  if semver check $REF_NAME; then
    # We are a tagged release. Use the version from the tag.
    # We strip leading 'v' so that this is a valid semver.
    local version=${REF_NAME#v}
  else
    # Otherwise, use the commit hash as the version.
    local version=$(git rev-parse HEAD)
  fi
  local previous_ids=$(docker images azteclabs/aztec --format "{{.ID}}" | uniq)
  docker build -f release-image/Dockerfile --build-arg VERSION=$version -t azteclabs/aztec:$(git rev-parse HEAD) .
  docker tag azteclabs/aztec:$(git rev-parse HEAD) azteclabs/aztec:latest

  # In CI, dump all files under /usr/src.
  if [ "$CI" -eq 1 ]; then
    docker run --rm --entrypoint /bin/bash azteclabs/aztec:latest -c 'cd /usr/src && find . -print | grep -v node_modules'
  fi

  # If we actually built a new image (not from cache), remove all but the just-built image.
  local new_ids=$(docker images azteclabs/aztec --format "{{.ID}}" | uniq)
  if [ "$previous_ids" != "$new_ids" ]; then
    echo "$previous_ids" | xargs -r docker rmi -f
  fi
}
export -f build_image

function build {
  echo_header "release-image build"

  if ! command -v docker &>/dev/null; then
    echo "Docker is required to build the release image. Skipping."
    exit 0
  fi

  if ! cache_download release-image-base-$hash.zst; then
    # yarn resolves the production dependency tree inside this build, so a private release has to
    # get its registry config in. The credential is a BuildKit secret because that is the only way
    # in that never lands in a layer, and it goes straight from the environment, so it is not
    # written to disk at all. The yarnrc holds no credential — only the variable name — and is a
    # secret mount for an unrelated reason: it lives in $HOME, and COPY and bind mounts can read
    # only from the build context. BUILDKIT is explicit because Dockerfile.base's RUN --mount does
    # not parse under the legacy builder.
    # Sourced here and not inherited: each project's bootstrap runs as its own make subprocess, so
    # the credential yarn-project's build exported is gone by now. Writing the config again is
    # idempotent, and a no-op when no credential is set.
    source $ci3/source_npm_auth
    local base_secret=""
    if [ -n "${NPM_AUTH_YARNRC:-}" ]; then
      # The yarnrc names the credential variables it needs, and a BuildKit RUN sees only what is
      # mounted into it, so each one this run might have goes in as its own secret.
      base_secret="--secret id=yarnrc,src=$NPM_AUTH_YARNRC"
      [ -z "${NPM_TOKEN:-}" ] || base_secret+=" --secret id=npmtoken,env=NPM_TOKEN"
      [ -z "${NPM_USERNAME:-}" ] || base_secret+=" --secret id=npmuser,env=NPM_USERNAME"
      [ -z "${NPM_PASSWORD:-}" ] || base_secret+=" --secret id=npmpass,env=NPM_PASSWORD"
    fi
    denoise "cd .. && DOCKER_BUILDKIT=1 docker build --pull $base_secret --build-arg BUILD_IMAGE=\"$BUILD_IMAGE\" -f release-image/Dockerfile.base -t azteclabs/release-image-base ."
    docker save azteclabs/release-image-base:latest > release-image-base
    cache_upload release-image-base-$hash.zst release-image-base
  else
    docker load < release-image-base
  fi

  denoise "build_image"

  if semver check "${REF_NAME:-}"; then
    denoise "build_prover_agent_image"
  fi
}

function test_cmds {
  if ! command -v docker &>/dev/null; then
    exit 0
  fi

  # Very simple sanity tests. The wallet is not reached through the image's entrypoint, so it gets its own check that
  # all of its modules resolve.
  echo "$hash docker run --rm azteclabs/aztec --version"
  echo "$hash docker run --rm --entrypoint node azteclabs/aztec /usr/src/yarn-project/cli-wallet/dest/bin/index.js --version"
}

function release {
  echo_header "release-image release"

  source $root/scripts/source_release_target
  docker_login
  local repo=${DOCKER_REGISTRY%/}

  # We strip leading 'v' so that this is a valid semver.
  tag=${REF_NAME#v}
  docker tag azteclabs/aztec:$COMMIT_HASH $repo/aztec:$tag-$(arch)
  do_or_dryrun docker push $repo/aztec:$tag-$(arch)

  docker tag azteclabs/aztec-prover-agent:$COMMIT_HASH $repo/aztec-prover-agent:$tag-$(arch)
  do_or_dryrun docker push $repo/aztec-prover-agent:$tag-$(arch)
}

# Assemble the multi-arch manifest lists (e.g. aztec:1.0.0 from aztec:1.0.0-amd64 and
# aztec:1.0.0-arm64). Run from the release orchestrator (ci.sh release) after both arch jobs
# have pushed their images; imagetools only talks to the registry, so no local images are needed.
function release_docker_manifest {
  echo_header "release-image manifest"

  source $root/scripts/source_release_target
  docker_login
  local repo=${DOCKER_REGISTRY%/}

  local tag=${REF_NAME#v}
  local image
  for image in aztec aztec-prover-agent; do
    do_or_dryrun docker buildx imagetools create -t $repo/$image:$tag \
      $repo/$image:$tag-amd64 \
      $repo/$image:$tag-arm64
  done

  # We also release with our dist_tag, e.g. 'latest', 'staging' or 'nightly'.
  # docker buildx imagetools create -t $repo/aztec:$(dist_tag) \
  #   $repo/aztec:$tag-amd64 \
  #   $repo/aztec:$tag-arm64
}

# Publish the just-built image so a Kubernetes cluster can pull it. The network deploy and bench
# jobs run against real GKE namespaces, which cannot use an image that only exists in the local
# docker daemon, so an unreleased commit needs to reach a registry before it can be deployed.
#
# These go to aztec-dev rather than aztec: the tags are per-commit build artifacts with no
# lifecycle, and mixing thousands of them into the repo operators pull from would bury the
# released versions. Nothing outside CI is expected to pull aztec-dev, and its tags may be
# pruned at any time.
#
# Only the node image is pushed. Deployments leave PROVER_AGENT_DOCKER_IMAGE unset, so the prover
# agents run this same image; the dedicated prover-agent image only exists to bake in the CRS, and
# is only built for tagged releases anyway.
function push_pr {
  echo_header "release-image push_pr"

  source $root/scripts/source_release_target
  docker_login
  local image=$(pr_image_name)
  docker tag azteclabs/aztec:$COMMIT_HASH $image
  do_or_dryrun docker push $image
}

# The name push_pr publishes, for the deploys that consume it: one definition, so the image a
# deploy asks for is the image that was pushed.
function pr_image_name {
  source $root/scripts/source_release_target
  echo "${DOCKER_REGISTRY%/}/aztec-dev:$COMMIT_HASH"
}

case "$cmd" in
  "")
    build
    ;;
  *)
    default_cmd_handler "$@"
    ;;
esac
