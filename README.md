# AI Access Check

A GitHub Action that measures whether AI crawlers and answer engines can reach, read and cite your site, and fails the job when that access regresses.

Three separate things have to be true before an answer engine can quote a page, and a deploy can break any of them without breaking a single test:

1. **robots.txt has to allow the fetcher.** A rule written to stop model training routinely catches the search and assist fetchers too, which is what removes a site from cited answers.
2. **The edge has to serve the request.** A WAF rule or bot-management setting can refuse a request that identifies as `GPTBot` or `PerplexityBot` while serving the same URL to a browser. When that happens, robots.txt is documentation and the firewall is the policy.
3. **The HTML has to carry text without JavaScript.** A fetcher that receives an empty shell has nothing to quote, whatever robots.txt permits.

This action measures all three on every push, prints the evidence to the job summary, and exits non-zero when the result crosses a threshold you set.

## Minimal usage

```yaml
- uses: taylorsmithgg/ai-access-check@v1
  with:
    domain: example.com
```

Defaults: fail below a score of 70, fail on any answer-engine block, fail on any edge block.

## Full usage

```yaml
name: AI access
on: [push]

jobs:
  ai-access:
    runs-on: ubuntu-latest
    permissions:
      pull-requests: write   # only needed for comment-on-pr
    steps:
      - uses: taylorsmithgg/ai-access-check@v1
        id: ai
        with:
          domain: example.com
          min-score: "80"
          fail-on-answer-engine-block: "true"
          fail-on-edge-block: "true"
          api-key: ${{ secrets.CRAWL_CENSUS_API_KEY }}
          comment-on-pr: "true"
        env:
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}   # required for comment-on-pr

      - name: Use the outputs
        run: |
          echo "score=${{ steps.ai.outputs.score }} grade=${{ steps.ai.outputs.grade }}"
          echo "report: ${{ steps.ai.outputs.report-url }}"
```

`comment-on-pr` maintains one comment per pull request and rewrites it in place on later runs. It needs `permissions: pull-requests: write` and `GITHUB_TOKEN` in the step environment, because the action takes no token input. Without a token the action writes the job summary, prints a notice, and carries on; a comment failure never changes the exit code.

## Checking several domains

```yaml
jobs:
  ai-access:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        domain: [example.com, docs.example.com, blog.example.com]
    steps:
      - uses: taylorsmithgg/ai-access-check@v1
        with:
          domain: ${{ matrix.domain }}
          min-score: "75"
```

`fail-fast: false` keeps one failing domain from cancelling the others, so a single run tells you the state of every property.

## Weekly report, no comment

Access changes without a deploy: a WAF rule ships, a vendor updates a managed bot list, a CDN turns on a new AI-blocking default. A scheduled run catches that. This job writes a job summary and nothing else.

```yaml
name: AI access drift
on:
  schedule:
    - cron: "17 6 * * 1"
  workflow_dispatch:

jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: taylorsmithgg/ai-access-check@v1
        with:
          domain: example.com
          min-score: "0"                       # report only, never fail
          fail-on-answer-engine-block: "false"
          fail-on-edge-block: "false"
          comment-on-pr: "false"
```

## Inputs

| Input | Default | Meaning |
| --- | --- | --- |
| `domain` | required | Bare hostname to audit, such as `example.com`. A scheme or path is stripped. |
| `min-score` | `70` | Minimum AI access score, on the 0-100 scale, required to pass. |
| `fail-on-answer-engine-block` | `true` | Fail when robots.txt disallows any answer-engine fetcher at the site root. |
| `fail-on-edge-block` | `true` | Fail when an AI user agent is refused at the edge while a browser is served. |
| `api-key` | none | Crawl Census API key, sent as a bearer token. Raises the rate limit. |
| `comment-on-pr` | `true` | On `pull_request` events, post one comment and update it in place. |

## Outputs

| Output | Example | Meaning |
| --- | --- | --- |
| `score` | `92` | AI access score on the 0-100 scale. |
| `grade` | `A` | Letter grade derived from the score. |
| `blocks-answer` | `12` | Answer-engine fetchers disallowed at the site root. |
| `blocks-training` | `14` | Training crawlers disallowed at the site root. |
| `ua-blocked` | `true` | An AI user agent was refused at the edge. |
| `report-url` | `https://crawlcensus.com/site/example.com` | Full public report. |

Outputs are written before the exit code is decided, so a later step can read them from a failed run with `if: always()`.

## Exit codes

Exit 1 when any of these hold:

- `score` is below `min-score`.
- `fail-on-answer-engine-block` is true and `blocks-answer` is greater than 0.
- `fail-on-edge-block` is true and `ua-blocked` is true.
- An input is invalid, or the API could not be reached after three attempts.

Exit 0 otherwise. Every failure reason is emitted as a `::error::` annotation; points lost on individual checks are emitted as `::warning::` annotations, capped at the ten annotations GitHub renders per step.

## What leaves the runner

The action calls a hosted API: `POST https://crawlcensus.com/api/v1/scan`. The request body is `{"domain":"<your domain>"}` and nothing else. No repository contents, no file paths, no environment variables, no build artifacts. `api-key` is sent as a bearer header when you set it. Crawl Census then fetches your public site from its own infrastructure, exactly as a crawler would; the audit measures the live origin, not the checkout.

Results for a domain are public, because the point of the census is a comparable public record. If that is not acceptable for a hostname, do not scan it.

## Rate limits

The unauthenticated endpoint allows a limited number of calls per IP: 60 requests per day, shared across all endpoints, and a live scan counts more than one unit because it fetches a third-party origin. Hosted runners share outbound addresses, so a busy repository can meet that ceiling. An API key raises the allowance and counts it per account rather than per IP, which also makes a matrix build predictable. A scan of a domain audited minutes earlier returns the stored result rather than re-fetching.

When the allowance is gone the API answers `429` with `retry-after`. The action retries twice with backoff on a `429` or a `5xx`; if the API asks for a wait longer than 60 seconds it fails immediately with the reason rather than holding a runner open.

## Runtime

Plain Node ESM using only built-ins and global `fetch`. Zero dependencies, no bundler, no `package.json` needed at runtime, nothing to audit for supply chain risk. It runs unchanged on the `node20` and `node24` action runtimes.

## Scoring

The 100 points split across four dimensions: reach 40, read 25, structure 20, attribution 15, resolved from 27 individual checks. Each check reports its own weight and the points it earned, and the job summary lists every check that did not pass. Full method: <https://crawlcensus.com/methodology>.

## Licence

MIT for this action. Measurements come from Crawl Census under CC BY 4.0.

Source: Crawl Census (crawlcensus.com)
