# Set up the listing hours reminder

1. Create an incoming webhook named **Venue hours** in the Google Chat space that should receive the reminders.
2. Save its URL as the repository Actions secret `GOOGLE_CHAT_HOURS_WEBHOOK_URL`.
3. Manually run **Sync Hours Data** on `main` to test. The first run posts one reminder listing every special date in the next 45 days. If there are none, it posts nothing.
