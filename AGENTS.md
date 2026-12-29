# Instructions for AI agents

These instructions apply to AI coding agents, and to contributors who use them.
[CONTRIBUTING.md](CONTRIBUTING.md) holds the code style, and where tests and fixtures go: follow it.

## AI assistance

- Using an AI tool is allowed, under the sole responsibility of a human author.
- That person is the author of each commit: an AI tool is never its author or co-author.
- Do not add AI trailers or footers to a commit message:
  no `Co-Authored-By:` naming an AI tool, no "Generated with" line, no link to a session.
- The AI tool may be mentioned in the description of a pull request.

## Pull requests

- Keep one concern per pull request, in one commit, with a [Conventional Commits](https://www.conventionalcommits.org/) title such as `fix(mp4): …`.
- Choose the type of the title by what the change does for a user of the library.
  It tells which release the change needs:

  | Type          | Use when                                                                           | Release |
  |---------------|------------------------------------------------------------------------------------|---------|
  | `api`         | the public API or supported behaviour breaks: users may have to change their code | major   |
  | `feat`        | a feature is added: an option, a function, a format or a common tag                | minor   |
  | `fix`         | something is broken: a wrong value, a lost tag or an exception                     | patch   |
  | `improvement` | nothing is broken, no feature is added: the result is more complete or precise  | patch   |
  | `perf`        | the result is the same, faster or with less memory                                 | patch   |
  | `refactor`    | the result is the same, the code is in a better shape                              | patch   |

  A minor release adds something a user can start to use; a patch release changes nothing in how the library is used.
  A major release may require users to change their code: discuss such a change in an issue first.
  A change in the metadata values which are read does not count as a breaking change.
- Describe the problem and the change, and refer to the specification or reference implementation it follows.
- Base a change on the specification or on files written by real software, and say which.
  Claim only what you verified.
- Do not add a runtime dependency, and do not change `yarn.lock`, unless that is the purpose of the pull request.
- Share who benefits: link in the issue or pull request to the project which uses music-metadata, or which needs the change.
  "N/A" is a valid answer as well.

## Tests

- Add a test which fails without the change.
- Prefer an audio fixture, a file written by real software, over data which the test builds in memory.
- Reuse an existing fixture in `test/samples` when it covers the case.
- Keep a new fixture as short as possible, but complete: do not truncate it.

## Before you push

```shell
yarn lint
yarn typecheck
yarn test
```
