TESTDATA_REPO               := o3co/xx.hocon
TESTDATA_REF                := main
EXPECTED_DIR                := tests/lightbend/testdata/expected
UNITS_DIR                   := tests/lightbend/testdata/hocon/units-default
UNQUOTED_STARTS_DIR         := tests/lightbend/testdata/unquoted-starts
UNQUOTED_PARENS_DIR         := tests/lightbend/testdata/hocon/unquoted-parens
DEFERRED_RESOLUTION_DIR     := tests/lightbend/testdata/hocon/deferred-resolution
DEFERRED_RESOLUTION_EXP_DIR := tests/lightbend/testdata/expected/hocon/deferred-resolution
KEY_HYPHEN_DIR              := tests/lightbend/testdata/hocon/key-hyphen-position
PATH_EXPR_WS_DIR            := tests/lightbend/testdata/hocon/path-expr-whitespace
ARRAY_ROOT_DIR              := tests/lightbend/testdata/hocon/array-root
PATH_EMPTY_SEGMENT_DIR      := tests/lightbend/testdata/hocon/path-empty-segment
UNQUOTED_FORBIDDEN_DIR      := tests/lightbend/testdata/hocon/unquoted-forbidden
QUOTED_CONTROL_DIR          := tests/lightbend/testdata/hocon/quoted-control
OPTIONAL_CYCLE_REPEAT_DIR   := tests/lightbend/testdata/hocon/optional-cycle-repeat
EMITTER_ROUNDTRIP_DIR       := tests/testdata/emitter-roundtrip
INCLUDE_PACKAGE_DIR         := tests/lightbend/testdata/hocon/include-package
# resolution-model §12 groups (the #67 window); tracked, refreshed here.
WINDOW_GROUPS               := resolution-model resolve-memo stack-override subst-removed-target include-optional-prior

.PHONY: testdata test

testdata:
	@if [ -f .xx-hocon-version ] && [ -d "$(EXPECTED_DIR)" ] && [ -d "$(UNITS_DIR)" ] && [ -d "$(UNQUOTED_STARTS_DIR)" ] && [ -d "$(UNQUOTED_PARENS_DIR)" ] && [ -d "$(DEFERRED_RESOLUTION_DIR)" ] && [ -d "$(KEY_HYPHEN_DIR)" ] && [ -d "$(PATH_EXPR_WS_DIR)" ] && [ -d "$(ARRAY_ROOT_DIR)" ] && [ -d "$(PATH_EMPTY_SEGMENT_DIR)" ] && [ -d "$(UNQUOTED_FORBIDDEN_DIR)" ] && [ -d "$(QUOTED_CONTROL_DIR)" ] && [ -d "$(OPTIONAL_CYCLE_REPEAT_DIR)" ] && [ -d "$(EMITTER_ROUNDTRIP_DIR)" ] && [ -d "$(INCLUDE_PACKAGE_DIR)" ] && ! for g in $(WINDOW_GROUPS); do [ -d "tests/lightbend/testdata/hocon/$$g" ] || echo missing; done | grep -q missing; then \
	  remote_sha=$$(curl -sf "https://api.github.com/repos/$(TESTDATA_REPO)/commits/$(TESTDATA_REF)" | grep '"sha"' | head -1 | cut -d'"' -f4) && \
	  local_sha=$$(cat .xx-hocon-version) && \
	  if [ "$$remote_sha" = "$$local_sha" ]; then \
	    echo "Expected JSON up to date ($$local_sha)"; exit 0; \
	  fi; \
	fi; \
	tmpdir="$$(mktemp -d)" && \
	trap 'rm -rf "$$tmpdir"' EXIT INT TERM && \
	curl -sfL "https://github.com/$(TESTDATA_REPO)/archive/$(TESTDATA_REF).tar.gz" -o "$$tmpdir/archive.tar.gz" && \
	tar xzf "$$tmpdir/archive.tar.gz" -C "$$tmpdir" --strip-components=1 && \
	rm -rf "$(EXPECTED_DIR)" && \
	mkdir -p "$(EXPECTED_DIR)" && \
	mkdir -p "$(UNITS_DIR)" && \
	mkdir -p "$(UNQUOTED_STARTS_DIR)" && \
	mkdir -p "$(UNQUOTED_PARENS_DIR)" && \
	mkdir -p "$(DEFERRED_RESOLUTION_DIR)" && \
	mkdir -p "$(DEFERRED_RESOLUTION_EXP_DIR)" && \
	mkdir -p "$(KEY_HYPHEN_DIR)" && \
	mkdir -p "$(PATH_EXPR_WS_DIR)" && \
	mkdir -p "$(ARRAY_ROOT_DIR)" && \
	mkdir -p "$(PATH_EMPTY_SEGMENT_DIR)" && \
	mkdir -p "$(UNQUOTED_FORBIDDEN_DIR)" && \
	mkdir -p "$(QUOTED_CONTROL_DIR)" && \
	mkdir -p "$(OPTIONAL_CYCLE_REPEAT_DIR)" && \
	cp -R "$$tmpdir/expected/hocon/." "$(EXPECTED_DIR)/" && \
	{ [ ! -d "$$tmpdir/testdata/format-ingestion" ] || { rm -rf tests/lightbend/testdata/format-ingestion && cp -R "$$tmpdir/testdata/format-ingestion" tests/lightbend/testdata/format-ingestion; }; } && \
	cp -R "$$tmpdir/testdata/hocon/units-default/." "$(UNITS_DIR)/" && \
	cp -R "$$tmpdir/testdata/hocon/unquoted-starts/." "$(UNQUOTED_STARTS_DIR)/" && \
	cp -R "$$tmpdir/testdata/hocon/unquoted-parens/." "$(UNQUOTED_PARENS_DIR)/" && \
	cp -R "$$tmpdir/testdata/hocon/deferred-resolution/." "$(DEFERRED_RESOLUTION_DIR)/" && \
	cp -R "$$tmpdir/testdata/hocon/key-hyphen-position/." "$(KEY_HYPHEN_DIR)/" && \
	cp -R "$$tmpdir/testdata/hocon/path-expr-whitespace/." "$(PATH_EXPR_WS_DIR)/" && \
	{ [ ! -d "$$tmpdir/testdata/hocon/array-root" ] || cp -R "$$tmpdir/testdata/hocon/array-root/." "$(ARRAY_ROOT_DIR)/"; } && \
	cp -R "$$tmpdir/testdata/hocon/path-empty-segment/." "$(PATH_EMPTY_SEGMENT_DIR)/" && \
	cp -R "$$tmpdir/testdata/hocon/unquoted-forbidden/." "$(UNQUOTED_FORBIDDEN_DIR)/" && \
	{ [ ! -d "$$tmpdir/testdata/hocon/quoted-control" ] || cp -R "$$tmpdir/testdata/hocon/quoted-control/." "$(QUOTED_CONTROL_DIR)/"; } && \
	{ [ ! -d "$$tmpdir/testdata/hocon/optional-cycle-repeat" ] || cp -R "$$tmpdir/testdata/hocon/optional-cycle-repeat/." "$(OPTIONAL_CYCLE_REPEAT_DIR)/"; } && \
	{ [ ! -d "$$tmpdir/testdata/emitter-roundtrip" ] || { rm -rf "$(EMITTER_ROUNDTRIP_DIR)" && mkdir -p "$(EMITTER_ROUNDTRIP_DIR)" && cp -R "$$tmpdir/testdata/emitter-roundtrip/." "$(EMITTER_ROUNDTRIP_DIR)/"; }; } && \
	rm -rf "$(INCLUDE_PACKAGE_DIR)" && mkdir -p "$(INCLUDE_PACKAGE_DIR)" && cp -R "$$tmpdir/testdata/hocon/include-package/." "$(INCLUDE_PACKAGE_DIR)/" && \
	for g in $(WINDOW_GROUPS); do rm -rf "tests/lightbend/testdata/hocon/$$g" && mkdir -p "tests/lightbend/testdata/hocon/$$g" && cp -R "$$tmpdir/testdata/hocon/$$g/." "tests/lightbend/testdata/hocon/$$g/" || exit 1; done && \
	curl -sf "https://api.github.com/repos/$(TESTDATA_REPO)/commits/$(TESTDATA_REF)" | grep '"sha"' | head -1 | cut -d'"' -f4 > .xx-hocon-version && \
	echo "Done. Fetched $$(cat .xx-hocon-version)"

test:
	npx vitest run
