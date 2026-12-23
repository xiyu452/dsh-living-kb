# Changelog

## v0.4.1 — Slider switch and startup-race fix

- Redesigned the composer knowledge switch as a real sliding toggle: a compact track + knob (`role="switch"`, `aria-checked`), knob slides right with brand highlight when on and left/grey when off.
- Fixed the switch sometimes refusing to turn off (HTTP 404/405 from the Client UI API): route registration no longer reads `ctx.get('webServer')` once during plugin apply. The Host now uses Cordis optional-service `ctx.inject(['webServer'], …)`, so UI routes are registered whenever the HTTP carrier becomes active, even if it starts after the plugin.
- Added a regression self-test that applies the plugin while `webServer` is unavailable, then activates it and verifies all five routes register. Self-test suite is now 131 checks.

## v0.4.0 — Hybrid semantic retrieval

- Added optional local semantic retrieval through `@huggingface/transformers` and `Xenova/bge-small-zh-v1.5` (ONNX q8, about 24 MB), independent of the generative model and without any API key.
- BM25/FTS5 and dense-vector cosine recall run as two parallel branches; rankings fuse with weighted RRF and expose `matched_by`, rank and similarity provenance per hit.
- Adaptive fusion: short keyword/numeric queries stay BM25-balanced; natural-language questions lead with dense recall and damp noisy Han-bigram BM25 matches. Vector-only hits below `minSimilarity` are filtered.
- Vectors are stored as Float32 BLOBs in `chunk_vectors` inside `living.db`; both dead-store chunks and live entries are embedded. Missing vectors backfill lazily and coverage is reported by `lkb_status`.
- Embedding/model failure degrades to pure BM25 with `vector_error`; `lkb_search(mode="keyword")` forces lexical search.
- Test suite expanded to 128 checks, including real local-model semantic queries and fallback coverage.

## v0.3.0 — Sidebar panel, composer switch, understanding-first answers

- Added the Client UI half: a book-icon **活知识库 / Living knowledge base** sidebar panel showing the inbox path, inbox folders, per-library dead/live counts, recent live entries, and one-click actions to open folders or sync material.
- Added a per-conversation `role="switch"` **知识库 / Knowledge base** toggle to the composer. Off removes the knowledge-base prompt/live injection and rejects every `lkb_*` call for that Session only; state persists in `ui-state.json`.
- System guide now explicitly requires the active model to understand, filter and synthesise retrieved raw material before re-outputting it: conclusion first, explanation next, preserved facts/numbers/conditions, paraphrase without quotation marks, verbatim excerpts only on request, citations with title + `doc_id`, explicit conflicts/gaps.
- Added same-origin HTTP API used by the Client UI; UI operations reuse the same Host logic as tools.

## v0.2.0 — Desktop inbox and multi-library workflow

- Moved the recommended vault to `Desktop\活知识库` and added a drop zone (`死库投料区/<library>/`), where each top-level subfolder is an independent library with its own dead + live stores.
- Added `lkb_sync_inbox`: recursive ingest per library, unchanged-file skipping, content dedupe, clear unsupported/skip/error reporting; original files remain in the inbox.
- Documented that single-folder vs multi-library layout does not change model token usage, and that scanned PDFs/images should be OCR'd/cleaned into Markdown before ingestion.

## v0.1.0 — Initial living knowledge base

- DSH bundle with a Host half and six model-facing tools, later seven with inbox sync.
- Each named library has two compartments: a read-only **dead store** for user-provided material, and a model-editable **live store** for distilled specialization parameters/preferences/rules/glossary/conclusions.
- Local ingestion/extraction for Markdown, text, HTML, PDF text layers, DOCX, XLSX, PPTX, EPUB and code/data files; heading-aware chunking; SQLite FTS5/BM25 with Chinese per-character indexing and Han-bigram queries.
- Live entries are automatically injected into the system prompt within a character budget (newest first); live writes/updates/archives are persisted immediately and become visible to new sessions or the next user turn.
- `lkb_distill` creates/updates live entries; `lkb_forget`/`replaces` soft-archive stale entries without touching dead-store documents.
- Plain-Markdown mirror of extracted documents and live entries in the vault for portability.
