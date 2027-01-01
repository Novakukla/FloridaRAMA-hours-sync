# Enable Google Maps hours

1. After Google approves Business Profile API access, enable the My Business
   Account Management and Business Information APIs for the approved project.
   Download its **Desktop app** OAuth client file to a folder outside this checkout.
2. In the repository's GitHub settings, create the `google-maps` environment.
   Under **Deployment branches and tags**, select **Selected branches and tags**
   and add the single branch rule `main`. Leave `GOOGLE_HOURS_MODE` unset or `off`
   while setting up or renewing credentials.
3. From the checkout, run `node scripts/setup-google-hours.mjs "<path to client file>"`
   with GitHub CLI authenticated to the repository. Sign in with the account that
   manages the venue and choose its listing. The script checks the environment's
   branch rule and saves the credentials there.
   When choosing a different listing, delete `data/google-hours-sent.json` from `main` before going live; it describes the old listing.
4. Set the **repository** Actions variable `GOOGLE_HOURS_MODE` to `check` and
   manually run **Sync Hours Data** on `main`. Verify the dates and regular hours
   in **Sync Google special hours**. The Google job can validate the proposed
   listing update in this mode. The website's normal publication job still runs.
5. Set the variable to `live`. Verify that the expected special hours appear on
   the listing and that a second run sends no update. Check the website's weekly
   hours after the calendar data publishes.

Use `off` to pause Google sync. If Google refuses the refresh token, repeat
setup and the manual check before resuming live sync.
