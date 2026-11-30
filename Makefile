TESTDATA_REPO := o3co/xx.hocon
TESTDATA_REF  := main

# Every xx.hocon fixture is fetched by `make testdata`; none is tracked in this
# repo (xx.hocon is the single source). Each fetched dir is replaced whole:
#   xx testdata/hocon/             -> tests/lightbend/testdata/hocon/
#   xx expected/hocon/             -> tests/lightbend/testdata/expected/
#   xx testdata/format-ingestion/  -> tests/lightbend/testdata/format-ingestion/
#   xx testdata/emitter-roundtrip/ -> tests/testdata/emitter-roundtrip/
#   xx testdata/model-corpora/     -> tests/testdata/model-corpora/
# Each entry is <xx source dir>:<local dir>.
FETCHED := testdata/hocon:tests/lightbend/testdata/hocon \
           expected/hocon:tests/lightbend/testdata/expected \
           testdata/format-ingestion:tests/lightbend/testdata/format-ingestion \
           testdata/emitter-roundtrip:tests/testdata/emitter-roundtrip \
           testdata/model-corpora:tests/testdata/model-corpora

.PHONY: testdata test

testdata:
	@set -e; \
	remote_sha=$$(git ls-remote "https://github.com/$(TESTDATA_REPO).git" "refs/heads/$(TESTDATA_REF)" | cut -f1); \
	[ -n "$$remote_sha" ] || { echo "cannot read the $(TESTDATA_REPO) $(TESTDATA_REF) commit" >&2; exit 1; }; \
	present=1; \
	for pair in $(FETCHED); do [ -d "$${pair#*:}" ] || present=0; done; \
	if [ $$present = 1 ] && [ -f .xx-hocon-version ] && [ "$$(cat .xx-hocon-version)" = "$$remote_sha" ]; then \
	  echo "Test data up to date ($$remote_sha)"; exit 0; \
	fi; \
	tmpdir="$$(mktemp -d)"; \
	trap 'rm -rf "$$tmpdir"' EXIT INT TERM; \
	curl -sfL "https://github.com/$(TESTDATA_REPO)/archive/$$remote_sha.tar.gz" -o "$$tmpdir/archive.tar.gz"; \
	tar xzf "$$tmpdir/archive.tar.gz" -C "$$tmpdir" --strip-components=1; \
	: "The version file goes first, so a fetch stopped halfway refetches next time."; \
	rm -f .xx-hocon-version; \
	for pair in $(FETCHED); do \
	  src="$${pair%%:*}"; dst="$${pair#*:}"; \
	  case "$$dst" in tests/?*) ;; *) echo "refusing to replace $$dst" >&2; exit 1 ;; esac; \
	  [ -d "$$tmpdir/$$src" ] || { echo "$(TESTDATA_REPO) has no $$src" >&2; exit 1; }; \
	  rm -rf "./$$dst"; \
	  mkdir -p "$$dst"; \
	  cp -R "$$tmpdir/$$src/." "$$dst/"; \
	done; \
	echo "$$remote_sha" > .xx-hocon-version; \
	echo "Done. Fetched $$remote_sha"

test:
	npx vitest run
