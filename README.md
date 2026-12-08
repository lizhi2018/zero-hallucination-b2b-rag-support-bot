# Zero-Hallucination B2B RAG Support Bot

An industrial equipment support demo built with n8n, Qdrant, DashScope, PDF.js, and Vue. Answers carry page-level citations. The service declines unsupported questions and asks for a model when the evidence is ambiguous. The project name describes a design goal.

## How it works

- **Upload** — A password-protected n8n form accepts a text PDF. A private Node.js service reads text coordinates and matches model names to values in supported tables. Unmatched documents go to a private collection. Reprocessing a recognized revision replaces its automatically extracted specifications.
- **Chat** — n8n looks up verified specifications or retrieves manual text and validates a quoted answer. The chat service streams the validated response and its citations over SSE. Follow-up context is limited to the current conversation.
- **Support** — An unanswered request can show a prompt to contact the equipment support team.

## Setup

1. Run n8n, Qdrant and the two Node.js services on a private network. Use a Node.js release with native Fetch and an installed PDF.js legacy module. Set `PDFJS_MODULE` to the absolute path of its `legacy/build/pdf.mjs`, then run `node pdf-layout.mjs`. The extractor listens on port 7820 and is addressed as `industrial-rag-pdf-layout` by n8n.
2. Create Qdrant collections. Use `collection.json` for `industrial_rag_manuals`. For `industrial_rag_verified_specs` and `industrial_rag_pending_specs`, use `{"vectors":{},"on_disk_payload":true}`.
3. Edit `config.json` for your internal Qdrant address, DashScope endpoint and models, then run `node build-workflows.mjs`. Import **Chat** and **Manual Review** into n8n. Attach a DashScope Header Auth credential to **Embed** and **Select quote**, and a dedicated Basic Auth credential to the upload form. Publish both workflows.
4. Run `chat-stream.mjs` with `CHAT_STREAM_PORT=7821` and set `N8N_CHAT_URL` to the internal Chat webhook URL. Serve `index.html` and route `/api/chat-stream` to the chat service. The Nginx example illustrates limits and streaming; adapt its domain, certificate paths and upstream addresses.

The generator also exports an optional **Ingest** template for pre-extracted page text. The production demo uses **Manual Review** for PDF uploads. `demo-manual.json` is a fictional fixture for the optional text workflow.

## Test manuals

- [OMRON E3Z data sheet](https://www.ia.omron.com/products/family/407/download/catalog.html) — Supported sensing-distance table.
- [Schneider ATV320 Getting Started Annex (SCCR)](https://www.se.com/us/en/download/document/NVE21777/) — Supported drive power-rating table.
- [ABB ACS355 Quick Installation and Start-up Guide](https://library.e.abb.com/public/80127fbfd73f4ce98e8228c8dc643a86/EN_ACS355_QISG_C_A3.pdf) — Optional pre-extracted text workflow, including fault code 0009 on page 2.

The sample manuals are hosted by their manufacturers. Other PDF table layouts and scanned pages require additional extraction support.
