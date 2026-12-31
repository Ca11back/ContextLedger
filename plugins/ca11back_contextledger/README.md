---
locale: en
translations:
  zh-CN: README.zh-CN.md
---
# ContextLedger

Version 0.4.0 optionally collects images and other attachments without changing model inputs.

new-api logs who called which model and how many tokens they used, but not what was said. This plugin sends the content of eligible finished requests and replies to your own [ContextLedger](https://github.com/Ca11back/ContextLedger) service, where administrators can browse and search it in a web page.

## Before you install

This plugin only sends data. You need a running ContextLedger service that new-api can reach, for example in the same Docker network. Follow the [deployment guide](https://github.com/Ca11back/ContextLedger/blob/main/deploy/README.md) first.

- Plugin 0.4.0 works with new-api v1.0.0 and v1.0.0-rc.53.
- Upgrade to ContextLedger 1.2.0 or later first. Verify the version and wire 3 at `/healthz`.
- It is not a channel type. It needs no vendor account or API key.

## Privacy

This plugin stores request and reply content provided by the gateway. That can include personal data, internal documents or keys that someone pasted into a prompt.

- The data goes only to the address you configure. Nothing is sent to the plugin author or any third party.
- Tell your users that their conversations are recorded, and follow the rules that apply to you.
- Limit who can sign in to ContextLedger. Use the instance scope to select groups and models, then use **Reporting scope** to filter by user or API key.

## Setup

1. Install the plugin.
2. Create a request processing instance for it and fill in three fields:
   - **Ingestion URL**: the service's ingest address, for example `http://contextledger:3000/api/ingest`.
   - **Ingestion token**: the `LEDGER_INGEST_TOKEN` you set on the service.
   - **Source identity**: the same value as `LEDGER_SOURCE` on the service.
3. Choose which requests the instance applies to, then enable it.

Clients do not change anything. After the next requests pass through the gateway, refresh the ContextLedger page to see them.

### Choose request categories

**All eligible requests** keeps the existing scope by default. **Conversation requests only** includes Chat, Responses, Messages, Gemini generation, context compaction, Codex search and DeepSeek search and fetch routes. Memory requests, failures and retries on these routes count too. This option skips standalone image, audio, reranking, moderation, Realtime, task and unknown routes. Both options respect user and key filters.

Activity and charges cover recorded requests only. Check new-api for final billing. The plugin sends a client category without the request URL.

### Filter reports by user or API key

In **Request processing**, edit the ContextLedger instance. Under **Settings**, choose a **Reporting scope** and save the instance.

- **No identity filter** is the default. It hides both lists and keeps their saved values for later use.
- **Only record listed (allowlist)** sends a report when either its user ID or its API token ID matches. With both lists empty, it sends no reports.
- **Exclude listed (denylist)** skips a report when either ID matches. With both lists empty, it excludes no reports.

Enter one positive decimal ID per line in **User IDs** or **API token IDs**. A user ID covers all of that user's keys. A token ID covers that key alone. Find user IDs in the new-api **Users** table.

For keys already seen by ContextLedger, open **Activity Overview (活动总览)** and set a date range that includes the key's activity. Select the user for the correct gateway source under **用户**, then read the numeric ID in the **Key** list. For other keys, the owner can read the numeric `id` in their authenticated new-api token list (`GET /api/token/`). Enter only the numeric ID and keep the key secret private.

- To record all requests from user `17` and requests from key `208` owned by another user, choose **Only record listed (allowlist)**, enter `17` in **User IDs**, and enter `208` in **API token IDs**.
- To exclude only key `208`, choose **Exclude listed (denylist)**, leave **User IDs** empty, and enter `208` in **API token IDs**.

The policy applies to future reports evaluated by this instance. Other ContextLedger instances apply their own policies. Existing records follow the collector's retention settings.

## What it saves

The plugin trims each record so that people can read it:

- Encrypted fields such as `encrypted_content` are dropped. Nobody can read or audit them.
- Random padding in Responses stream deltas is removed before upload, including when the stream events are kept.
- For streamed replies, only the final reply is kept when it provably contains everything the stream fragments said.
- Extra attachment collection is off by default. Regular reports may still contain inline images, file IDs and signed links.
- The archive keeps request timing, protocol and model, gateway identity labels and IDs, and the available host usage and charges. Request paths, attempts, response content type, and original response size are omitted. The request-plugin summary contains up to 12 entries with plugin keys, stages, rejection or unchecked status, and counts of changes and masked spans when available. It marks truncated summaries and omits patch paths, values, and plugin messages.

It never sends the plugin configuration or request headers.

## How large conversations are sent

Long conversations repeat their whole history in every request. The plugin splits the content into small pieces and first sends only a list of their fingerprints. The service answers with the pieces it does not have yet, and the plugin uploads just those. The longer a conversation runs, the less each request has to upload.

## Extra attachments

Turn on images and other files separately. Synchronous uploads can add latency. Failed uploads let the request continue. Capture runs at egress for JSON or ingress for form files. Each hook sends up to eight attachments, 8 MiB each and 16 MiB combined. The plugin log carries a random batch ID. Truncation may prevent matching. Allow 23 MiB bodies on the ingestion proxy.

The collector keeps smaller lossy WebP copies at quality 60 by default without resizing. Disable compression to keep originals. Downloads of generated Images API results require trusted hosts in LEDGER_ARTIFACT_HOSTS on the collector. Text and mixed task URLs never trigger downloads.

## Limits

- The report hook allows four HTTP calls, each with up to 1 MiB of JSON. So one request can upload about 3 MiB of new content. A larger new conversation is saved as "incomplete" and finished by its next requests. Incomplete records that nobody finishes within 15 minutes are dropped.
- new-api 1.0 keeps up to 1 MiB of each response for reports. Beyond that limit, it keeps only complete stream events before the cutoff and omits the body of a non-streaming response.
- The [report queue](https://github.com/QuantumNous/new-api/blob/v1.0.0/pluginkit/v1.md#L2994-L3004) holds up to 256 requests and 64 MiB of request and response data combined. A single large request can exceed that budget and lose its report. Even after a successful attachment upload, ContextLedger needs the report to link the batch to its request.
- Gateway restarts and upload failures can leave gaps in the archive.
- Content is uploaded over the URL you configure. Use a private network or HTTPS.

Embedding requests (`format=embedding`) are not sent to ContextLedger.

Confirmed Codex Responses prewarm acknowledgements with no generated output are skipped, including those for which the gateway reports input charges. Real continuations, errors and ambiguous responses are recorded under the configured policy.
