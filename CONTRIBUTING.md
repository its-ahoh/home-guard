# Contributing

Thanks for helping! Bug reports, ideas and pull requests are welcome.

## Report a bug or suggest something

Open an [issue](https://github.com/its-ahoh/home-guard/issues). For a bug, say:

- what you did, what you expected and what happened instead
- your versions of Home Assistant and Home Guard
- what the log says, if anything (Settings > System > Logs)

Issues are public. Leave out your address, names, PINs, tokens and pictures of your home.

## Send a change

1. For anything bigger than a small fix, open an issue first, so that you don't do work that doesn't fit.
2. Fork the repository and make a branch from `main`.
3. Keep it to one subject per pull request.
4. Add or change a test when you change what the integration does. Then run all tests, with Python 3.14.2 or newer:

   ```bash
   pip install pytest-homeassistant-custom-component pyatv==0.18.0 "srptools<2" home-assistant-frontend
   pytest
   ```

5. Open a pull request against `main`. Say what changes for the user, and how you tried it. Add a picture if the page looks
   different.

New work goes into `custom_components/home_guard/`. `core/` and `app/` belong to the older version and only get fixes.

## What a change has to keep

- **The alarm comes first.** A speaker, phone or file that fails must not stop the siren or the other alerts.
- **It stays local.** No cloud service, account or tracking.
- **Every command checks the role** of the account that asks. The page alone is not a check.
- **Nothing private in the repository.** Use made-up names and homes in tests and pictures.
- **Use only sounds and pictures you made or may share** under the project's license.

## How a change gets in

Nobody pushes to `main` directly. Every change is a pull request, the tests and Hassfest have to pass, and the maintainer
decides and merges.

Your contribution gets the project's license, the [Apache License 2.0](LICENSE).
