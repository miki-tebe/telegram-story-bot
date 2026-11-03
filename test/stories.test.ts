import { test } from "node:test";
import assert from "node:assert/strict";
import { Api } from "teleproto";
import { classifyStories, noStoriesReply } from "../src/stories.ts";

function story(id: number, isPublic: boolean, protectedStory: boolean) {
  return new Api.StoryItem({ id, date: 1, expireDate: 2, public: isPublic, noforwards: protectedStory,
    media: new Api.MessageMediaPhoto({}), mediaAreas: [] });
}
test("includes protected public stories in the normal download path", () => {
  const protectedStory = story(7, true, true);
  const result = classifyStories([protectedStory]);
  assert.deepEqual(result.downloadable, [protectedStory]);
  assert.equal(result.protectedCount, 1);
});
test("includes both public story types while excluding private and incomplete stories", () => {
  const allowed = story(1, true, false);
  const protectedStory = story(2, true, true);
  const result = classifyStories([allowed, protectedStory, story(3, false, false), story(6, false, true),
    new Api.StoryItemSkipped({ id: 4, date: 1, expireDate: 2 }), new Api.StoryItemDeleted({ id: 5 })]);
  assert.deepEqual(result.downloadable, [allowed, protectedStory]);
  assert.equal(result.protectedCount, 1);
  assert.equal(result.nonPublicCount, 2);
  assert.equal(result.incompleteCount, 1);
});
test("empty, private and incomplete story replies describe different outcomes", () => {
  assert.match(noStoriesReply(classifyStories([])), /Older stories saved on the profile/);
  assert.match(noStoriesReply(classifyStories([story(1, false, false)])), /limited to contacts/);
  assert.match(noStoriesReply(classifyStories([new Api.StoryItemSkipped({ id: 1, date: 1, expireDate: 2 })])), /incomplete/);
});
