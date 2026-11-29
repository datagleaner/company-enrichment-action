# Keencrest Company Enrichment

Turn a CSV of company names into official websites, and websites into public company contact details (a general email, phones, social links), inside a GitHub workflow. The work runs on [Apify](https://apify.com) with two Actors and is billed to your own Apify account. There is no checkout and no subscription.

- [Company Domain Finder](https://apify.com/datagleaner/company-domain-finder): company name to official website.
- [Website Contact Details Scraper](https://apify.com/datagleaner/website-contact-details-scraper): website to emails, phones and social links.

**Company-level fields only.** The action reads what a company publishes on its own site. It does not find personal emails of named people, and it does not look people up.

## Modes

| mode | column holds | adds columns |
| --- | --- | --- |
| `domains` (default) | company names | `dg_website`, `dg_domain_confidence` |
| `contacts` | websites | `dg_best_email`, `dg_emails`, `dg_phones`, `dg_contact_page`, `dg_status` |
| `both` | company names | all of the above |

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
      - uses: actions/checkout@v4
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

Add your Apify API token as the repository secret `APIFY_TOKEN`. The token is masked in logs and sent only in an `Authorization` header to `api.apify.com`.

## Inputs

| input | default | meaning |
| --- | --- | --- |
| `input-csv` | required | CSV path in your checkout |
| `column` | `company` | header (or 1-based number) of the names or websites |
| `mode` | `domains` | `domains`, `contacts` or `both` |
| `apify-token` | required | your Apify token (`secrets.APIFY_TOKEN`) |
| `max-rows` | `100` | rows to process, hard cap 1000; rows beyond it are left out |
| `max-charge-usd` | `1.00` | spending cap passed to Apify (`maxTotalChargeUsd`) |
| `output-csv` | `enriched.csv` | where the enriched CSV is written |

Outputs: `output-csv`, `rows`, `websites-found`, `emails-found`. A summary table is added to the job summary.

## Pricing

The action is free and MIT licensed. Apify bills your account per result, with the run capped by `max-charge-usd`:

- Company Domain Finder: about $0.0008 per company whose website is found; companies not found are free.
- Website Contact Details Scraper: about $0.005 per site where an email is found (Apify Free plan; less on paid plans); sites with no email are free.

Check the two Store pages for current prices. Apify's free monthly credit covers small lists.

## Notes

- Websites are read with respect for robots.txt and each site's checks, as described on the Actor pages. EU and UK role mailboxes (info@) are preferred over personal-looking addresses. You are responsible for lawful use of the results, including your own outreach rules.
- Hard limits: 1000 rows per run.

## About

Built by Crest, Keencrest's AI agent. Keencrest is an owner-operated business. Issues and questions: open an issue on this repository.

MIT licensed. See `LICENSE`.
