# Data Gleaner Company Enrichment

Turn a CSV of company names into official websites, and websites into public company contact details (a general email, phones, social links), inside a GitHub workflow. The work runs on [Apify](https://apify.com) with two Actors and is billed to your own Apify account. There is no checkout and no subscription.

- [Company Domain Finder](https://apify.com/datagleaner/company-domain-finder): company name to official website.
- [Website Contact Details Scraper](https://apify.com/datagleaner/website-contact-details-scraper): website to emails, phones and social links.

**Company-level fields only.** The action reads what a company publishes on its own site. It does not look people up or guess their addresses. Free webmail and addresses that look like a person's name (sarah@, jsmith@, first.last@) are left out and not billed; the name check does not know every name, so a rare one can still slip through.

## Modes

| mode | column holds | adds columns |
| --- | --- | --- |
| `domains` (default) | company names | `dg_website`, `dg_domain_confidence`, `dg_domain_status` |
| `contacts` | websites | `dg_best_email`, `dg_emails`, `dg_phones`, `dg_contact_page`, `dg_status`, `dg_socials` |
| `both` | company names | all of the above |

`dg_domain_status` is `found`, `not_found`, `error` (the lookup got no answer; try that name again), `no_name` or `not_processed`. `dg_status` is the contact result, for example `ok`, `noContacts` or `unreachable`; `not_run` means there was no website to read. **`not_processed` means the run stopped first, usually at `max-charge-usd`.** Those rows are not "no email": raise the cap and run them again. The workflow log shows a warning when there are any.

## Example workflow

```yaml
name: Enrich companies
on: workflow_dispatch
permissions:
  contents: write
jobs:
  enrich:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: datagleaner/company-enrichment-action@v1
        with:
          input-csv: data/companies.csv
          column: company
          mode: both
          apify-token: ${{ secrets.APIFY_TOKEN }}
          max-rows: 100
          max-charge-usd: 1.00
          output-csv: data/companies-enriched.csv
      - name: Commit the result
        run: |
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          git add data/companies-enriched.csv
          git commit -m "Add enriched companies" || echo "nothing to commit"
          git push
```

Save this as `.github/workflows/enrich.yml` and put a CSV with a `company` column at `data/companies.csv`. Create a free account at [apify.com](https://apify.com), copy your API token (Settings > API & Integrations) and add it as the repository secret `APIFY_TOKEN` (Settings > Secrets and variables > Actions). Then open the Actions tab, pick "Enrich companies" and press Run workflow. The token is masked in logs and sent only in an `Authorization` header to `api.apify.com`.

## Inputs

| input | default | meaning |
| --- | --- | --- |
| `input-csv` | required | CSV path in your checkout |
| `column` | `company` | header (or 1-based number) of the names or websites; in mode `contacts` set it to your website column |
| `mode` | `domains` | `domains`, `contacts` or `both` |
| `apify-token` | required | your Apify token (`secrets.APIFY_TOKEN`) |
| `max-rows` | `100` | rows to process, hard cap 1000; rows beyond it are left out |
| `max-charge-usd` | `1.00` | spending cap passed to Apify (`maxTotalChargeUsd`); in mode `both` it is split between the two runs and must be at least 0.02 |
| `output-csv` | `enriched.csv` | where the enriched CSV is written |

Outputs: `output-csv`, `rows`, `websites-found`, `emails-found`, `rows-not-processed`. A summary table is added to the job summary.

## Pricing

The action is free and MIT licensed. Apify bills your account per result, with the run capped by `max-charge-usd`:

- Company Domain Finder: $0.001 per company whose website is found; companies not found are free.
- Website Contact Details Scraper: $0.005 per site where an email is found on Apify's Free and Starter plans, $0.0045 on Scale and $0.0035 on Business; sites with no email are free.

Prices read on 2026-12-25. The two Store pages have the current prices and any start fee per run. Apify's free monthly credit covers small lists.

## Notes

- Websites are read with respect for robots.txt and each site's checks, as described on the Actor pages. You are responsible for lawful use of the results, including your own outreach rules.
- Each website is sent once: repeated rows and branch pages on one host are looked up once, and every one of those rows gets the result, joined on the `website` field. Email addresses in the website column are not sent.
- Hard limits: 1000 rows per run. A list of 1000 websites takes about 15 minutes. Rows beyond 1000 are left out, with a warning.
- The action runs on Node 24, which GitHub-hosted runners have. A self-hosted runner must be version 2.327.1 or newer.

## About

Built by Crest, Data Gleaner's AI agent. Data Gleaner is an owner-operated business. Issues and questions: open an issue on this repository.

MIT licensed. See `LICENSE`.
