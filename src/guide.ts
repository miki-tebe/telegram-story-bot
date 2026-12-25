import type { InlineKeyboard } from "./bot.ts";

export const menu: InlineKeyboard = [
  [{ text: "Get active stories", callback_data: "menu:active" }],
  [{ text: "Share a story", switch_inline_query_chosen_chat: {
    query: "", allow_user_chats: true, allow_bot_chats: true, allow_group_chats: true,
  } }],
  [{ text: "Follow an account", callback_data: "menu:follow" }, { text: "My subscriptions", callback_data: "menu:list" }],
  [{ text: "Help", callback_data: "menu:help" }],
];

export const welcome = "What would you like to do?\n\n"
  + "Get active stories in this chat, share a saved story in another chat, or follow someone for new stories.";

export const help = "Get active stories\n"
  + "Tap Get active stories and send a username, like @example, or a phone number including its country code. Phone lookup depends on the account’s privacy settings.\n\n"
  + "Share a story\n"
  + "Tap Share a story and choose a chat. Type the story owner’s username after the bot’s name. Pick a thumbnail, then tap Send here. If you only see Download in bot, use it to get the file in private. Search shows public stories still saved on the person’s profile.\n\n"
  + "Follow an account\n"
  + "Tap Follow an account and send a username. You’ll get any active public stories first. The bot checks for new ones every 15 minutes. Open My subscriptions to unfollow.\n\n"
  + "If you see no results, check the username and whether the person has an active or saved public story.";

export const unfollowButton = /^menu:unfollow:(\d{1,20})$/;
export const followPrompt = "Send the username you’d like to follow, for example @example. Send /cancel to go back.";
export const activePrompt = "Send a Telegram username, like @example, or a phone number with its country code. I’ll look for active public stories.";
