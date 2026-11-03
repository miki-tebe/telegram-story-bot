import { Api } from "teleproto";

export function classifyStories(items: Api.TypeStoryItem[]) {
  const full = items.filter((story): story is Api.StoryItem => story instanceof Api.StoryItem);
  const publicStories = full.filter((story) => story.public === true);
  return {
    // Fetch accessible public media and upload it as a new file, rather than
    // forwarding the original story. The public visibility check still applies.
    downloadable: publicStories,
    protectedCount: publicStories.filter((story) => story.noforwards).length,
    nonPublicCount: full.length - publicStories.length,
    incompleteCount: items.filter((story) => story instanceof Api.StoryItemSkipped).length,
  };
}

export function noStoriesReply(result: { nonPublicCount: number; incompleteCount: number }): string {
  if (result.incompleteCount) return "Telegram returned incomplete story information. Please try again later.";
  if (result.nonPublicCount) return "No public active stories found for that account. Stories limited to contacts or selected viewers aren't downloaded.";
  return "No active stories found for that account. Older stories saved on the profile aren't included.";
}
