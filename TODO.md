# Synapsd TODO

Track open engine work here. See [README.md](README.md) for the current API,
storage layout and recovery procedures.

## First priority — mixed virtual trees and mounts

- [ ] Design a one-to-one view of a backend directory in a context tree.
      Test how creates, moves, renames and deletions at the source appear in
      the mounted view. Decide which operations the view allows.
- [ ] Define mount rules for context and directory subtrees. Resolve each
      mounted path to its origin, route permitted writes there, reject cycles,
      limit nesting depth and define when locks are acquired and released.
- [ ] Design mounts from other workspaces into Universe. Keep document IDs
      qualified by workspace and enforce permissions at each origin.
- [ ] Define how queries fan out across mounted workspaces. Cover duplicate
      paths to the same document, ranking, pagination and unavailable origins.
      Test two workspaces that use the same local document ID.
- [ ] Extract shared membership operations once the mount cases identify
      which context and directory operations have the same semantics.

## Trees and membership

- [ ] Journal placements made by `migrateDocumentMemberships` and directory
      `copyPath`. The workspace manifest and storage policy planner need the
      affected document IDs without waiting for a full scan.
- [ ] Decode URL-encoded paths at the transport boundary. Remove the second
      decode in `ContextTree.#normalizePath` and round-trip literal names such
      as `50%25 off`.
- [ ] Decide how mirrored trees preserve sibling folders named `Photos` and
      `photos` on a case-sensitive source. Test importing both at once.
- [ ] Coordinate with the canvas-server indexer on folders split between a
      sanitized name and the original source name, such as `Album _1999_`
      and `Album (1999)`. Only the source can supply the authoritative name.
- [ ] Enforce locks on move, remove, delete and rename.
- [ ] Specify root-layer behavior. Define label-layer semantics or remove the
      unused type.

## Search quality and indexing cost

- [ ] Exclude `stored://<backend>/<aa>/<bb>/<sha256>` keys from the file search
      text in [File.js](src/schemas/core/File.js). Keep filenames, user-facing
      paths and extracted text searchable. Verify that staging and releasing
      a blob enqueue no FTS rewrite, while renaming a file updates search.
- [ ] Audit existing vectors for stale revisions and missing eligible documents.
      Distinguish deliberate skips from gaps and backfill confirmed gaps only.
- [ ] Validate CLIP ViT-B/32 on a larger, manually judged set of positive and
      negative queries, including Universe's `/Architektúra` context. Check
      workspace overrides, hold the relative margin at `0.035`, test the
      `0.74` distance ceiling and compare image fusion weights `2` and `1`.
      Record calibration by model.
- [ ] Test quoted phrases across refinement steps. In the chain
      `winter` → `"aston martin"` → `blue`, later ranking must preserve the
      phrase constraint. Decide how punctuation, word boundaries and loose
      terms in the same step affect matching before adding another FTS index.

## Scale and operations

- [ ] Bound the bitmap cache. Measure cold reconstruction costs for large
      segmented bitmaps and protect live references during eviction and rollback.
- [ ] Keep broad scopes in Roaring through filtering and ranking. Audit explicit
      ID exports and session `ids` and `delta` events for unbounded materialization.
      Provide paging or streaming where a final result can still be large.
- [ ] Batch `rebuildL3()` replay in `Maintenance.replayDerivedPlane`. Group row
      reads and bitmap mutations, including timeline writes, and verify that
      batch APIs actually batch backend operations before the 7M-document
      Wikipedia import.
- [ ] Improve deep timeline pagination. The bounded sort still scans every
      candidate and retains up to `offset + limit` rows between batches.
      Evaluate a cursor with a stable document ID tie-breaker.
- [ ] Benchmark 100M to 1B documents across terabytes of data. Include dense
      and sparse scopes, partitioned vector filters, concurrent ingestion and
      queries, deletes, ID reuse, crash recovery and restore. Track throughput,
      tail latency, peak memory, bytes written and index size.
- [ ] Measure search queue backlog and write latency during sustained ingestion.
      Tune per-table compaction thresholds and check for starvation when writes
      never stop. A running Lance optimization can still delay later batches.
- [ ] Gate LMDB compaction on measured reclaimable bytes and available disk space.

### Deferred — per-workspace ID capacity

- [ ] Guard the allocator at `0xffffffff`. Test a batch that combines recycled
      IDs with a counter allocation near exhaustion. Failure must leave both
      the counter and the free pool intact.
- [ ] When a workspace needs more than 32 bits, compare a prefix address layer
      with segment-local Roaring32 ordinals against a 64-bit Roaring build.
      Include stable external IDs, memory cost and cross-segment queries.

## Dedicated design session — LanceDB replacement

- [ ] Prototype retrieval over immutable sealed segments and a mutable ingest
      segment. Define stable IDs, deletion tombstones and background compaction.
- [ ] Intersect workspace permissions, context or directory membership, schema,
      features, S2 spatial coverage, temporal intervals and live documents as
      bitmap masks before scoring.
- [ ] Score selective scopes directly. For broad scopes, test progressively
      longer Matryoshka prefixes, rerank survivors at full precision, fuse
      lexical and semantic results and hydrate only the final page.
- [ ] Track model generations, input hashes and document revisions. Test
      re-embedding and switching generations while queries are active.
- [ ] Compare recall, latency, bytes read and storage against LanceDB on the
      same corpus before choosing a cutover plan. One billion 512-dimensional
      float32 vectors occupy 2.048 TB before metadata, indexes or extra chunks.

### Semantic anchors and reranking

- [ ] Benchmark Inferd's codebook assignments and establish how many anchors
      each document can emit. A point BSI holds one value per document.
- [ ] Compare model-keyed bitmaps or quantizer bands, occurrence IDs with
      sortable 64-bit codes, and semantic trees with ancestor widening.
      Measure recall when widening. S2 or Hilbert key proximity alone cannot
      establish semantic similarity.
- [ ] Define `anchor:` separately from physical `geo:` filters. Accept normalized
      anchor paths or unsigned 64-bit IDs represented as hex or BigInt.
- [ ] Add model-specific presence and seen ledgers, store, clear, inspect and
      query operations, and atomic switching between model spaces. Verify
      reproducibility from documents and a versioned external codebook.
- [ ] Evaluate a short-term memory reranker over a bounded candidate set.
      Benchmark a bitmap overlap combinator for Inferd or Agentd. Keep clocks
      and decay outside the engine and define score normalization across spaces
      before combining weighted scores.

## Query and write contracts

In priority order, update the engine and consumers together.

1. [ ] Standardize result envelopes and errors. Distinguish empty results from
       failures, and exact counts from bounded retrieval counts. Specify ID,
       metadata and document projections for JSON and WebSocket responses.
2. [ ] Align one-shot queries and sessions on one spec for scope, match,
       ranking and pagination. Normalize URL and token shorthand and align
       engine and workspace `list()` and `search()` behavior.
3. [ ] Specify session consistency. Separate time anchoring, live updates and
       snapshot guarantees. Document `patch()` array concatenation and `set()`
       replacement. Correlate cue updates, results and events with revisions.
4. [ ] Expose refinement stages, candidate counts, contributing timelines,
       sources and time bounds. Identify which stages are exact predicates
       and which use bounded retrieval.
5. [ ] Report created, updated and deduplicated outcomes. Correlate batch
       items with failures, define replace and patch semantics, and distinguish
       committed rows from completed search indexing.

- [ ] Test event ordering, WebSocket serialization and concurrent sessions.
- [ ] Implement or remove the recognized `g:` and `re:` filters. Settle the
      raw bitmap filter sigil.

### Live sessions and events

- [ ] Intersect literal ID cues with live documents in `QuerySession`. Test
      deletion, tombstones and recycled IDs in session counts and deltas.
- [ ] Invalidate unresolved path cues when a missing path is created. Verify
      that an open live session gains the first matching document.
- [ ] Survey consumers and remove membership-only `document.updated` and
      `document.removed` aliases and their payload keys (`memberships`,
      `contextArray`, `directoryArray`, `featureArray`). Preserve content
      updates and test single and batch link/unlink events in
      [the event contract suite](tests/event-payload-contract.test.js).

## Timelines

- [ ] Evaluate opt-in exact row refinement below the entry's covering precision.
      Measure hour and minute tiers for dense calendars where sub-day floors
      currently clamp to a day.
- [ ] If chronological listing of individual occurrences becomes necessary,
      derive it alongside the tiled index from `timelines[]`. Preserve variable
      fan-out, open intervals and deterministic rebuilds. Keep entity-level
      occurrences as separate documents linked by the application.

## Generated descriptions and summaries

- [ ] Separate descriptions of what a document is from summaries of what it
      says. Allow short documents to have only a description. Keep human
      comments separate.
- [ ] Store model and version provenance with per-model seen bitmaps. Support
      switching back to a model without regenerating valid text.
- [ ] Invalidate generated text on content changes only. Expose a paged
      `getUndescribedDocIds(kind, schemas)` gap query for reconciliation.
- [ ] Queue derived search updates through `SearchWriteQueue`. Keep generated
      text out of document checksums and test wipe and regeneration from the
      document and versioned model.
- [ ] Coordinate with Inferd on text summarization, audio transcription and
      opt-in per-modality ingestion budgets. Coordinate with canvas-server on
      replacing the summary metadata patch and exposing both fields to the
      UI and agents.

## Deferred — Git workflow documents

Use a ticket context such as `ctx:/ops/infra/jira-1234` to test visibility of
two branches, their pull requests and the ticket through ordinary membership.
Keep commit history, trees and blobs in Git. Use checkout tools for history
and directory indexing for working files.

- [ ] Define `data/schema/git/repo` keyed by the SHA-256 of the canonical
      remote URL. Store local checkouts as `file://<deviceId>/path` locations
      on that row. Keep unconnected URLs as links until a connector or clone
      supplies repository identity.
- [ ] Group distinct forks and mirrors with `git/root/<root-commit-sha>`.
      Use root commit provenance for a local-only repo and define how to
      re-key it when a remote appears.
- [ ] Define `data/schema/git/branch` keyed by ref URL with `name`, `base`,
      `headSha`, `state` (active, merged or deleted), `lastCommitAt` and
      `cloneUrl`. Keep the base branch as a field until queries justify
      a `git/base/<name>` feature.
- [ ] Define `data/schema/task/pull-request` as a Task subtype so task and
      status filters include PRs. Register a `git` timeline for branches and
      PRs from creation through merge or deletion, open while active.
- [ ] Allocate an unused `implements` predicate ID in
      [predicates.js](src/indexes/edges/predicates.js) for branch or PR to
      ticket. Use `derived-from` for cherry-picked PRs and `authored-by`
      for authors.
- [ ] Coordinate with canvas-server on GitHub branch and PR ingestion, local
      clone registration and tree placement under the repository's
      `branches/<name>` and `pulls/<n>` paths. Link work carrying a ticket key
      to every context already holding that ticket.

## Schemas and relations

- [ ] Coordinate adoption of the published JSON Schema endpoint by web
      consumers and retire copied enums and app-specific bundled schemas as
      consumers take ownership.
- [ ] Defer remote schema registration until a consumer needs it. Resolve
      persistence, scope and checksum identity first.
- [ ] Benchmark reverse identity and relation queries before adding
      per-identity or relation-presence bitmaps. Require a concrete workload
      before extending traversal beyond one hop.
