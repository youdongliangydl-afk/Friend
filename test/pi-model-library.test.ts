import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Profile } from '../src/pi/shared';
import {
  aliasKey,
  aliasStorageKey,
  canHideModel,
  displayName,
  groupModelProfiles,
  hiddenModelsStorageKey,
  modelGroupKey,
  modelMenuVisible,
  modelOrderStorageKey,
  profileLabelsEvent,
  readAliases,
  readHiddenModels,
  readModelOrder,
  saveAlias,
  saveModelMenuVisibility,
  saveModelOrder,
} from '../src/pi/renderer/profile-labels';

const profile: Profile = {
  id: 'stored-profile',
  model: 'ep-original-model',
  baseUrl: 'https://fixture.invalid/v1',
  active: false,
  locked: false,
};

test('model labels and hidden-menu preferences preserve real identity and protected bindings', () => {
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const storage = new Map<string, string>();
  const window = new EventTarget();
  let changes = 0;
  window.addEventListener(profileLabelsEvent, () => changes++);
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
  });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: window });
  try {
    assert.equal(modelMenuVisible(profile, readHiddenModels()), true);
    assert.equal(displayName(profile, readAliases()), profile.model);
    saveAlias(profile, '  常用模型  ');
    saveModelMenuVisibility(profile, false);
    assert.equal(displayName(profile, readAliases()), '常用模型');
    assert.equal(displayName(profile, readAliases(), true), '常用模型');
    assert.equal(modelMenuVisible(profile, readHiddenModels()), false);
    assert.equal(modelMenuVisible(profile, readHiddenModels(), profile.id), true);
    const active = { ...profile, active: true };
    const environment = { ...profile, id: 'environment' };
    assert.equal(canHideModel(active), false);
    assert.equal(canHideModel(environment), false);
    assert.equal(modelMenuVisible(active, readHiddenModels()), true);
    assert.equal(modelMenuVisible(environment, new Set([aliasKey(environment)])), true);
    saveModelMenuVisibility(environment, false);
    assert.equal(readHiddenModels().has(aliasKey(environment)), false);
    assert.equal(modelMenuVisible(profile, readHiddenModels()), false);
    const replacedModel = { ...profile, model: 'replacement' };
    const replacedConnection = { ...profile, baseUrl: 'https://another.invalid/v1' };
    for (const replacement of [replacedModel, replacedConnection]) {
      assert.equal(displayName(replacement, readAliases()), replacement.model);
      assert.equal(modelMenuVisible(replacement, readHiddenModels()), true);
    }
    saveAlias(profile, '');
    saveModelMenuVisibility(profile, true);
    assert.equal(displayName(profile, readAliases()), profile.model);
    assert.equal(modelMenuVisible(profile, readHiddenModels()), true);
    assert.equal(changes, 5);
    const peer = { ...profile, id: 'peer', model: 'second', active: true };
    const another = { ...profile, id: 'another', model: 'third' };
    const independent = { ...profile, id: 'different', provider: 'another-provider' };
    const profiles = [profile, peer, independent, another];
    const modelIds = () =>
      groupModelProfiles(profiles, readModelOrder()).map(([, models]) => models.map((model) => model.id));
    assert.deepEqual(modelIds(), [[profile.id, peer.id, another.id], [independent.id]]);
    assert.equal(saveModelOrder(profiles, profile.id, another.id), true);
    assert.deepEqual(modelIds(), [[peer.id, another.id, profile.id], [independent.id]]);
    assert.equal(saveModelOrder(profiles, profile.id, another.id), true);
    assert.deepEqual(modelIds(), [[peer.id, profile.id, another.id], [independent.id]]);
    assert.equal(saveModelOrder(profiles, profile.id, independent.id), false);
    assert.deepEqual(modelIds(), [[peer.id, profile.id, another.id], [independent.id]]);
    const extra = { ...profile, id: 'extra', model: 'newly-added' };
    assert.deepEqual(groupModelProfiles([extra, ...profiles], readModelOrder())[0][1], [
      peer,
      profile,
      another,
      extra,
    ]);
    assert.equal(readModelOrder()[modelGroupKey(peer)][0], aliasKey(peer));
    assert.deepEqual(profiles, [profile, peer, independent, another]);
    assert.equal(peer.active, true);
    storage.set(modelOrderStorageKey, '{bad');
    assert.deepEqual(modelIds(), [[profile.id, peer.id, another.id], [independent.id]]);
    storage.set(hiddenModelsStorageKey, '{}');
    storage.set(aliasStorageKey, '{broken');
    assert.equal(modelMenuVisible(profile, readHiddenModels()), true);
    assert.deepEqual(readAliases(), {});
  } finally {
    if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});
