# Security Policy

## Reporting a vulnerability

Please report security issues **privately** via GitHub Security Advisories
("Report a vulnerability" under the repository's **Security** tab). We aim to
acknowledge reports within a few business days.

Do not open a public issue for a suspected vulnerability.

## Scope

Counsel OS is a set of skills, prompts, and knowledge that runs inside
[Claude Code](https://docs.claude.com/en/docs/claude-code) or Claude Desktop on
your own machine, over your own markdown vault. It runs with your local
credentials and shell. When reporting, please note:

- Counsel OS operates on the documents and vault you point it at, with the
  permissions of the invoking user. Treat the machine and vault as the trust
  boundary.
- Your practice profile, client documents, and any secrets belong in your local
  vault / environment — never commit them here.
- Counsel OS is **not legal advice** and does not replace a licensed attorney's
  judgment. Security reports about incorrect legal output are better filed as
  regular issues unless they enable a concrete exploit.

## Trust model

A vault folder, its settings file, and each document in it can come from a
different person. Counsel OS treats them as untrusted data.

- **External MCP servers.** A vault can name an MCP server, but it cannot start
  one. You approve the exact command or URL for that vault folder on each
  machine. The approval is in the Counsel OS home folder, outside the vault. A
  change to the command, the arguments, the environment variable names, or the
  URL needs a new approval. The approval does not cover the content of a script,
  or of a package that the command downloads.
- **Privacy policy.** A privacy value that is not recognized is treated as Local
  Only. This machine keeps a record of each vault policy. A missing or changed
  settings file cannot make that policy weaker. Only you can, and you must
  confirm the change.
- **Document text.** Model prompts mark document text as untrusted. A document
  cannot supply a passing result: the program checks the quote behind each claim
  about a clause. A model can still be wrong, or can miss a clause. Read the
  document before you rely on a result.
- **Links.** Counsel OS shows the full address and asks you before it opens a
  link from model output.

## Supported versions

Fixes land on the latest released version. Pin a tag if you need stability.
