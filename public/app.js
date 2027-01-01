import { confirmAction } from './confirm.js';

const $ = id => document.getElementById(id);
const roomPath = /^\/room\/[a-z0-9][a-z0-9_-]*\/?$/.test(location.pathname) ? location.pathname.replace(/\/$/, '') : '';
if (roomPath) document.querySelector('.brand').href = roomPath;
const view = { generation: 0, room: null, unlocked: false, busy: false, expires: null };
let musicOutput = 'living-room';
const icons = { light: 'Light', audio: 'Audio', access: 'Access', power: 'Power', display: 'Display' };

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(label, callback, secondary = false) {
  const node = element('button', label, secondary ? 'secondary' : '');
  node.type = 'button';
  node.addEventListener('click', callback);
  return node;
}

async function api(path, body, signal) {
  const response = await fetch(roomPath + '/api/' + path, {
    signal,
    ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const data = await response.json();
  if (response.status === 401 && data.error === 'Pair this browser first.') showPairing();
  if (!response.ok) throw Error(data.error ?? 'Request failed.');
  return data;
}

let noticeSource;
function notice(text, source = 'general') {
  noticeSource = text ? source : undefined;
  $('notice').textContent = text;
  $('notice').hidden = !text;
}

const feedbackTimers = new WeakMap();
function setFeedback(node, message) {
  clearTimeout(feedbackTimers.get(node));
  node.textContent = message;
  if (message) feedbackTimers.set(node, setTimeout(() => {
    node.textContent = '';
    feedbackTimers.delete(node);
  }, 15000));
  else feedbackTimers.delete(node);
}

function stateLabel(card) {
  if (['on', 'off'].includes(card.state) && card.actions.some(action =>
    action.showsCardState && action.toggleState === card.state)) return '';
  if (!card.temperature) return card.state;
  const { current, target, low, high, unit } = card.temperature;
  const currentLabel = Number.isFinite(current) ? 'Current ' + current + ' ' + unit + ' · ' : '';
  return currentLabel + (low === undefined ? 'Target ' + target + ' ' + unit
    : 'Heat ' + low + ' ' + unit + ' · Cool ' + high + ' ' + unit);
}

function cardLayout(card) {
  const t = card.temperature;
  const actions = card.actions.map(({ white, brightness, toggleState, ...action }) =>
    [action, white?.min, white?.max, Boolean(brightness), Boolean(toggleState)]);
  return JSON.stringify([card.label, card.musicOutput, card.musicHandoff, card.musicLibrary, card.musicBrowsePosition, actions, t?.min, t?.max, t?.unit, t?.low !== undefined]);
}

function temperatureField(card, key, label) {
  const input = document.createElement('input');
  input.type = 'number';
  input.className = 'target-temperature';
  input.min = card.temperature.min;
  input.max = card.temperature.max;
  input.step = 'any';
  input.required = true;
  input.value = card.temperature[key];
  input.dataset.temperatureKey = key;
  input.setAttribute('aria-label', label + ' for ' + card.label + ' in ' + card.temperature.unit);
  input.addEventListener('input', () => { input.dataset.edited = 'true'; });
  const field = element('label', label, 'temperature-field');
  field.append(input);
  return { input, field, key };
}

function sliderDialog(card, limits, send, brightness = false) {
  const title = brightness ? 'Brightness' : 'White temperature';
  const action = brightness ? 'Set brightness' : 'Set white';
  const dialog = element('dialog', null, 'white-dialog');
  dialog.setAttribute('aria-label', title + ' for ' + card.label);
  const output = element('output');
  const slider = document.createElement('input');
  slider.type = 'range';
  slider.min = limits.min;
  slider.max = limits.max;
  slider.step = '1';
  slider.value = limits.current ?? Math.round((limits.min + limits.max) / 2);
  slider.setAttribute('aria-label', brightness ? 'Brightness in percent' : 'White temperature in Kelvin');
  const update = () => { output.value = slider.value + (brightness ? '%' : ' K'); };
  slider.addEventListener('input', update);
  update();
  const help = element('div', null, 'white-range-labels');
  help.append(element('span', brightness ? 'Dim' : 'Warm'), element('span', brightness ? 'Bright' : 'Cool'));
  const feedback = element('p');
  feedback.setAttribute('role', 'status');
  const controls = element('div', null, 'buttons');
  controls.append(button('Cancel', () => dialog.close(), true), button(action, async event => {
    feedback.textContent = '';
    if (await send(event.currentTarget, { [brightness ? 'brightness' : 'kelvin']: slider.valueAsNumber },
      error => { feedback.textContent = error; })) dialog.close();
  }));
  dialog.append(element('h2', title), output, slider, help, feedback, controls);
  return dialog;
}

function updateToggle(button, action) {
  const state = action.toggleState;
  button.dataset.toggleAction = action.id;
  const shuffle = state === 'shuffle-on' || state === 'shuffle-off';
  button.dataset.toggleState = shuffle ? state.slice(8) : state;
  const playback = state === 'playing' || state === 'not-playing';
  button.textContent = shuffle ? action.label + (state === 'shuffle-on' ? ': On' : ': Off')
    : playback ? (state === 'playing' ? 'Pause' : 'Play')
    : state === 'on' ? 'On' : state === 'off' ? 'Off' : action.label;
  button.setAttribute('aria-label', playback ? button.textContent : action.label);
  if (state === 'unknown' || playback) button.removeAttribute('aria-pressed');
  else button.setAttribute('aria-pressed', String(state === 'on' || state === 'shuffle-on'));
}

function updateCardState(output, card) {
  const track = card.kind === 'music' && [card.media?.media_title, card.media?.media_artist].filter(Boolean).join(' — ');
  const label = [stateLabel(card), track].filter(Boolean).join(' · ');
  output.textContent = label ?? '';
  output.hidden = !label;
}

function showCards(cards) {
  const previous = [...$('cards').children];
  if (previous.length === cards.length && previous.every((node, index) =>
    node.dataset.layout === cardLayout(cards[index]))) {
    previous.forEach((node, index) => {
      const output = node.querySelector('.card-state');
      updateCardState(output, cards[index]);
      node.querySelector('.card-state-error').textContent = cards[index].stateError ?? '';
      for (const dialog of node.querySelectorAll('dialog[data-brightness-action]:not([open])')) {
        const action = cards[index].actions.find(action => action.id === dialog.dataset.brightnessAction);
        if (Number.isFinite(action?.brightness?.current)) {
          const input = dialog.querySelector('input');
          input.value = action.brightness.current;
          input.dispatchEvent(new Event('input'));
        }
      }
      for (const button of node.querySelectorAll('[data-toggle-action]')) {
        const action = cards[index].actions.find(action => action.id === button.dataset.toggleAction);
        if (action) updateToggle(button, action);
      }
      for (const input of node.querySelectorAll('.target-temperature')) {
        if (!input.matches(':focus') && !input.dataset.edited) {
          input.value = cards[index].temperature[input.dataset.temperatureKey];
        }
      }
    });
    return;
  }
  $('cards').replaceChildren(...cards.map(card => {
    const node = element('article', null, 'card');
    node.dataset.layout = cardLayout(card);
    if (card.kind === 'music') node.classList.add('music-card');
    if (card.kind !== 'music') node.append(element('p', icons[card.kind] ?? 'Device', 'kind'));
    node.append(element('h2', card.label));
    const output = element('p', null, 'state card-state');
    updateCardState(output, card);
    node.append(output);
    if (card.musicOutput) {
      const label = element('label', 'Playback output', 'music-output');
      const select = element('select');
      for (const [value, name] of [['living-room', 'Living Room'], ['whole-house', 'Whole house']]) {
        const option = element('option', name);
        option.value = value;
        select.append(option);
      }
      select.value = card.musicOutput;
      select.addEventListener('change', async () => {
        if (view.busy || !view.room) {
          select.value = card.musicOutput;
          return;
        }
        const requested = select.value;
        if (requested === card.musicOutput) return;
        if (!card.musicHandoff) {
          musicOutput = requested;
          showCards([]);
          void refresh();
          return;
        }
        const room = view.room;
        view.busy = true;
        ++view.generation; // Ignore any old-output poll already in flight.
        select.disabled = true;
        setFeedback(feedback, 'Switching output…');
        try {
          await api(room.id + '/actions/' + card.musicHandoff, {
            handoffFrom: card.musicOutput, musicOutput: requested,
          });
          if (view.room === room) {
            musicOutput = requested;
            if (noticeSource === 'handoff') notice('');
            showCards([]);
          }
        } catch (error) {
          if (view.room === room) {
            select.value = card.musicOutput;
            setFeedback(feedback, '');
            notice(error.message, 'handoff');
          }
        } finally {
          view.busy = false;
          select.disabled = false;
          if (view.room === room) await refresh();
        }
      });
      label.append(select);
      node.append(label);
    }
    const stateError = element('p', card.stateError ?? '', 'card-state-error');
    const feedback = element('p', '', 'card-feedback');
    feedback.setAttribute('role', 'status');
    node.append(stateError, feedback);
    const controls = element('div', null, 'buttons');
    const browse = card.musicLibrary !== undefined
      ? button('Browse music', () => browseMusic(view.room, card, () => setFeedback(feedback, 'Command sent.')), true) : null;
    const browsePosition = card.musicBrowsePosition ?? 'first';
    if (browse) {
      browse.classList.add('music-browse');
      if (browsePosition === 'first') controls.append(browse);
    }
    const picker = element('dialog', null, 'white-dialog');
    picker.setAttribute('aria-label', 'Select camera for ' + card.label);
    const choices = element('div', null, 'buttons');
    const pickerFeedback = element('p', '', 'card-feedback');
    pickerFeedback.setAttribute('role', 'status');
    for (const action of card.actions) {
      const color = action.input === 'color' ? document.createElement('input') : null;
      if (color) {
        color.type = 'color';
        color.value = '#ffffff';
        color.className = 'light-color';
        color.setAttribute('aria-label', 'Color for ' + card.label);
      }
      let temperatures = [];
      if (action.input === 'temperature' && card.temperature) {
        temperatures = card.temperature.low === undefined
          ? [temperatureField(card, 'target', 'Target')]
          : [temperatureField(card, 'low', 'Heat'), temperatureField(card, 'high', 'Cool')];
      }
      const sendAction = async (trigger, values, showError) => {
        if (view.busy || !view.room) return false;
        const selected = view.room;
        view.busy = true;
        trigger.disabled = true;
        setFeedback(feedback, '');
        try {
          if (action.confirm && !await confirmAction(action.label + ' — ' + card.label + '?', {
            confirmLabel: action.label,
          })) return false;
          // The room or protected card may have disappeared while confirmation was open.
          if (selected !== view.room || !trigger.isConnected) return false;
          await api(selected.id + '/actions/' + action.id, { confirmed: action.confirm, ...values,
            ...(card.musicOutput ? { musicOutput: card.musicOutput } : {}) });
          if (selected === view.room) setFeedback(feedback, 'Command sent.');
          return true;
        } catch (error) {
          if (selected === view.room) {
            setFeedback(feedback, error.message);
            showError?.(error.message);
          }
          return false;
        } finally {
          view.busy = false;
          trigger.disabled = false;
          await refresh();
        }
      };
      if (action.cameraPicker) {
        choices.append(button(action.label, async event => {
          pickerFeedback.textContent = '';
          if (await sendAction(event.currentTarget, {}, error => { pickerFeedback.textContent = error; })) {
            picker.close();
          }
        }, true));
        continue;
      }
      if (action.input === 'white' || action.input === 'brightness') {
        const brightness = action.input === 'brightness';
        const limits = brightness && action.brightness
          ? { min: 1, max: 100, current: action.brightness.current } : action.white;
        if (limits) {
          const dialog = sliderDialog(card, limits, sendAction, brightness);
          if (brightness) dialog.dataset.brightnessAction = action.id;
          node.append(dialog);
          controls.append(button(action.label, () => dialog.showModal(), true));
        } else {
          const unavailable = button(action.label, () => {}, true);
          unavailable.disabled = true;
          controls.append(unavailable, element('p', (brightness ? 'Brightness' : 'White temperature') + ' is unavailable for this light.', 'state'));
        }
        continue;
      }
      const triggerButton = button(action.label, async event => {
        if (temperatures.some(({ input }) => !input.reportValidity())) return;
        const values = color ? { color: color.value } : Object.fromEntries(temperatures.map(({ input, key }) =>
          [key === 'target' ? 'temperature' : key, input.valueAsNumber]));
        if (await sendAction(event.currentTarget, values)) {
          for (const { input } of temperatures) delete input.dataset.edited;
        }
      }, true);
      if (action.toggleState) updateToggle(triggerButton, action);
      if (action.input === 'temperature' && !temperatures.length) {
        triggerButton.disabled = true;
        controls.append(element('p', 'Thermostat targets are unavailable. Check the HA state and integration version.', 'state'));
      }
      if (color || temperatures.length) {
        const group = element('div', null, 'color-control');
        group.append(...(color ? [color] : temperatures.map(({ field }) => field)), triggerButton);
        if (color && action.white) {
          const dialog = sliderDialog(card, action.white, sendAction);
          group.append(button('White', () => dialog.showModal(), true));
          node.append(dialog);
        }
        controls.append(group);
      } else {
        controls.append(triggerButton);
      }
      if (browse && browsePosition === 'after:' + action.id) controls.append(browse);
    }
    if (browse && !browse.parentNode) controls.append(browse);
    if (choices.childElementCount) {
      choices.append(button('Cancel', () => picker.close(), true));
      picker.append(element('h2', 'Select camera'), pickerFeedback, choices);
      controls.append(button('Select camera', () => {
        pickerFeedback.textContent = '';
        picker.showModal();
      }, true));
      node.append(picker);
    }
    node.append(controls);
    return node;
  }));
}

function browseMusic(room, card, onSuccess) {
  const dialog = element('dialog', null, 'white-dialog music-picker');
  dialog.setAttribute('aria-label', 'Browse music');
  const form = element('form', null, 'music-filters');
  const category = element('select');
  category.setAttribute('aria-label', 'Music category');
  for (const [value, label] of [['playlist', 'Playlists'], ['album', 'Albums'], ['artist', 'Artists'],
    ['track', 'Songs'], ['radio', 'Radio']]) {
    const option = element('option', label);
    option.value = value;
    category.append(option);
  }
  const search = element('input');
  search.type = 'search';
  search.placeholder = 'Search library';
  search.setAttribute('aria-label', 'Search library');
  search.maxLength = 60;
  let favorites = false;
  const favorite = button('Favorites only', () => {
    favorites = !favorites;
    favorite.setAttribute('aria-pressed', String(favorites));
    searchLibrary();
  }, true);
  favorite.setAttribute('aria-pressed', 'false');
  form.append(search, category, favorite);
  const status = element('p');
  status.setAttribute('role', 'status');
  const results = element('div', null, 'grocery-items');
  const path = room.id + '/music-library/' + card.musicLibrary;
  const output = card.musicOutput ?? 'living-room';
  let generation = 0;
  let playing = false;
  let filter;
  let searchTimer;
  const selectedRoom = () => dialog.open && view.room === room && (!card.musicOutput || musicOutput === output);
  const load = async page => {
    if (playing) return;
    const current = ++generation;
    status.textContent = 'Loading library…';
    results.replaceChildren();
    try {
      const data = await api(path, { operation: 'browse', output, page, ...filter });
      if (current !== generation || !selectedRoom()) return;
      status.textContent = data.items.length ? '' : 'No matching media.';
      for (const item of data.items) {
        const play = button(item.name, async event => {
          if (playing || view.busy || !selectedRoom()) return;
          const trigger = event.currentTarget;
          playing = true;
          view.busy = true;
          trigger.disabled = true;
          status.textContent = 'Starting playback…';
          try {
            await api(path, { operation: 'play', output, uri: item.uri });
            if (dialog.open) dialog.close();
            if (view.room === room) onSuccess?.();
          } catch (error) {
            if (dialog.open) status.textContent = error.message;
          } finally {
            playing = false;
            view.busy = false;
            trigger.disabled = false;
            if (view.room === room) void refresh();
          }
        }, true);
        play.setAttribute('aria-label', 'Play ' + item.name);
        play.append(element('span', 'Play', 'music-play-label'));
        results.append(play);
      }
      const pages = element('div', null, 'buttons');
      if (page > 0) pages.append(button('Previous page', () => load(page - 1), true));
      if (data.more) pages.append(button('Next page', () => load(page + 1), true));
      if (pages.childElementCount) results.append(pages);
    } catch (error) {
      if (current === generation && selectedRoom()) status.textContent = error.message;
    }
  };
  const searchLibrary = () => {
    clearTimeout(searchTimer);
    filter = { kind: category.value, query: search.value.trim(), favorites };
    void load(0);
  };
  form.addEventListener('submit', event => { event.preventDefault(); searchLibrary(); });
  category.addEventListener('change', searchLibrary);
  search.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(searchLibrary, 300);
  });
  dialog.addEventListener('close', () => {
    clearTimeout(searchTimer);
    dialog.remove();
  }, { once: true });
  const heading = element('div', null, 'music-picker-heading');
  heading.append(element('h2', 'Play on ' + (output === 'whole-house' ? 'Whole house' : 'Living Room')),
    button('Close', () => dialog.close(), true));
  category.autofocus = true;
  dialog.append(heading, form, status, results);
  document.body.append(dialog);
  dialog.showModal();
  searchLibrary();
}

const groceryCard = element('section', null, 'card grocery-card');
groceryCard.hidden = true;
$('recipes').before(groceryCard);
const groceryTitle = element('h2', 'Grocery list');
const groceryForm = element('form', null, 'buttons grocery-entry');
const groceryInput = element('input');
groceryInput.setAttribute('aria-label', 'Grocery item');
groceryInput.placeholder = 'Add an item';
groceryInput.maxLength = 200;
groceryInput.required = true;
const groceryAdd = element('button', 'Add');
groceryAdd.type = 'submit';
groceryForm.append(groceryInput, groceryAdd);
const groceryFeedback = element('p');
groceryFeedback.setAttribute('role', 'status');
const grocerySync = element('p');
grocerySync.setAttribute('role', 'status');
const groceryOpen = element('div', null, 'grocery-items');
const groceryDone = element('details');
const grocerySummary = element('summary', 'Checked items');
const groceryChecked = element('div', null, 'grocery-items');
groceryDone.append(grocerySummary, groceryChecked);
const groceryClear = button('Clear grocery list', async event => {
  const trigger = event.currentTarget;
  const room = groceryRoom;
  const title = groceryTitle.textContent;
  if (groceryWriting || !room || !await confirmAction('Remove every item from ' + title + ' in Mealie?', {
    title: 'Clear grocery list', confirmLabel: 'Clear list',
  })) return;
  if (room !== groceryRoom || title !== groceryTitle.textContent || trigger.hidden) return;
  void writeGrocery('clear', { confirmed: true }, trigger, 'Grocery list cleared.',
    'Could not clear the grocery list');
}, true);
groceryClear.hidden = true;
groceryCard.append(groceryTitle, groceryForm, groceryFeedback, grocerySync, groceryOpen, groceryDone, groceryClear);
let groceryRoom;
let groceryReading;
let groceryWriting = false;
let grocerySnapshot = '';
let groceryVersion = 0;

function resetGroceries() {
  ++groceryVersion;
  groceryRoom = null;
  groceryCard.hidden = true;
  groceryOpen.replaceChildren();
  groceryChecked.replaceChildren();
  groceryFeedback.textContent = '';
  grocerySync.textContent = '';
  groceryTitle.textContent = 'Grocery list';
  groceryInput.value = '';
  grocerySnapshot = '';
  groceryDone.open = false;
  groceryClear.hidden = true;
}

async function refreshGroceries(room) {
  if (groceryReading === room || groceryRoom !== room || groceryWriting) return;
  groceryReading = room;
  const version = groceryVersion;
  try {
    const list = await api(room.id + '/groceries');
    if (groceryRoom !== room || version !== groceryVersion) return;
    grocerySync.textContent = '';
    const snapshot = JSON.stringify(list);
    if (snapshot === grocerySnapshot) return;
    grocerySnapshot = snapshot;
    groceryTitle.textContent = list.name || 'Grocery list';
    const unchecked = list.items.filter(item => !item.checked);
    const checked = list.items.filter(item => item.checked);
    const row = item => button((item.checked ? 'Undo: ' : 'Check off: ') + item.label, e => {
      void writeGrocery('check', { itemId: item.id, checked: !item.checked }, e.currentTarget,
        item.checked ? 'Item restored.' : 'Item checked off.', 'Could not update item');
    }, true);
    groceryOpen.replaceChildren(...(unchecked.length ? unchecked.map(row) : [element('p', 'No unchecked items.')]));
    groceryChecked.replaceChildren(...checked.map(row));
    grocerySummary.textContent = 'Checked items (' + checked.length + ')';
    groceryDone.hidden = !checked.length;
    groceryClear.hidden = !list.items.length;
  } catch (error) {
    if (groceryRoom === room) grocerySync.textContent = 'Could not refresh groceries. ' + error.message;
  } finally {
    if (groceryReading === room) groceryReading = null;
  }
}

async function writeGrocery(action, data, trigger, success, failure, feedback = groceryFeedback) {
  const room = groceryRoom;
  if (!room || room !== view.room || groceryWriting) return false;
  ++groceryVersion;
  groceryWriting = true;
  trigger.disabled = true;
  feedback.textContent = '';
  try {
    await api(room.id + '/groceries' + (action ? '/' + action : ''), data);
    if (groceryRoom === room) feedback.textContent = success;
    return true;
  } catch (error) {
    if (groceryRoom === room) feedback.textContent = failure + '. ' + error.message;
    return false;
  } finally {
    trigger.disabled = false;
    groceryWriting = false;
    if (groceryRoom) void refreshGroceries(groceryRoom);
  }
}

groceryForm.addEventListener('submit', async event => {
  event.preventDefault();
  const item = groceryInput.value;
  if (await writeGrocery('', { note: item }, groceryAdd, 'Item added.', 'Could not add item')
      && groceryInput.value === item) groceryInput.value = '';
});

let refreshingRoom = false;
async function refresh({ background = false } = {}) {
  const room = view.room;
  if (!room || (background && refreshingRoom)) return;
  const generation = ++view.generation;
  refreshingRoom = true;
  try {
    const data = await api(room.id + (musicOutput === 'whole-house' ? '?music=whole-house' : ''),
      undefined, AbortSignal.timeout(7000));
    if (generation !== view.generation) return;
    view.unlocked = data.unlocked;
    view.expires = data.expires;
    $('title').textContent = room.name + (data.unlocked ? ' controls' : '');
    $('access').hidden = !data.protected;
    $('access').textContent = data.unlocked ? 'Lock controls' : 'Protected controls';
    const loadRecipes = data.recipes && $('recipes').hidden;
    $('recipes').hidden = !data.recipes;
    if (data.groceries) {
      groceryRoom = room;
      groceryCard.hidden = false;
      void refreshGroceries(room);
    } else if (groceryRoom) resetGroceries();
    showCards(data.cards);
    if (noticeSource === 'refresh') notice('');
    if (loadRecipes) void recipes();
  } catch (error) {
    if (generation === view.generation) notice(error.message, 'refresh');
  } finally {
    if (generation === view.generation || !view.room) refreshingRoom = false;
  }
}

let recipeRequest = 0;
async function recipes(page = 1, id = '') {
  const room = view.room;
  const current = ++recipeRequest;
  const results = $('recipe-results');
  const query = new URLSearchParams({ q: $('query').value, page });
  results.replaceChildren(element('p', 'Loading recipes.'));
  try {
    const data = await api(room.id + '/recipes' + (id ? '/' + id : '?' + query));
    if (current !== recipeRequest || room !== view.room) return;
    results.replaceChildren();
    if (id) {
      const recipe = element('article', null, 'recipe');
      recipe.append(button('Back to recipes', () => recipes(page), true), element('h3', data.name));
      if (data.description) recipe.append(element('p', data.description));
      for (const [label, items, tag] of [['Ingredients', data.ingredients, 'ul'], ['Instructions', data.steps, 'ol']]) {
        if (!items.length) continue;
        const list = element(tag);
        list.append(...items.map(item => element('li', item)));
        recipe.append(element('h4', label), list);
      }
      if (groceryRoom === room) {
        const feedback = element('p');
        feedback.setAttribute('role', 'status');
        recipe.append(button('Add ingredients to grocery list', event => {
          void writeGrocery('recipe', { slug: id }, event.currentTarget, 'Ingredients added.',
            'Could not add ingredients', feedback);
        }, true), feedback);
      }
      results.append(recipe);
      return;
    }
    const list = element('div', null, 'buttons');
    list.append(...data.items.map(item => button(item.name, () => recipes(page, item.slug), true)));
    if (page > 1) list.append(button('Previous page', () => recipes(page - 1)));
    if (data.more) list.append(button('Next page', () => recipes(page + 1)));
    results.append(list);
    if (!data.items.length) results.append(element('p', 'No recipes found.'));
  } catch (error) {
    if (current === recipeRequest && room === view.room) results.replaceChildren(element('p', error.message));
  }
}

$('recipe-search').addEventListener('submit', event => {
  event.preventDefault();
  void recipes();
});
$('pin-cancel').addEventListener('click', () => $('pin-dialog').close());
$('access').addEventListener('click', async () => {
  if (view.busy) return;
  if (!view.unlocked) {
    $('pin-form').reset();
    $('pin-error').hidden = true;
    $('pin-dialog').showModal();
    return;
  }
  view.busy = true;
  try {
    await api(view.room.id + '/lock', {});
    ++view.generation;
    view.unlocked = false;
    view.expires = null;
    showCards([]);
    notice('');
    await refresh();
  } catch (error) {
    notice(error.message);
  } finally {
    view.busy = false;
  }
});
$('pin-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (view.busy) return;
  view.busy = true;
  try {
    await api(view.room.id + '/unlock', { pin: $('pin').value });
    $('pin-form').reset();
    $('pin-dialog').close();
    notice('');
    await refresh();
  } catch (error) {
    $('pin-error').textContent = error.message;
    $('pin-error').hidden = false;
  } finally {
    view.busy = false;
  }
});

function showPairing() {
  ++view.generation;
  resetGroceries();
  view.room = null;
  view.unlocked = false;
  view.expires = null;
  $('title').textContent = 'Home Control';
  $('access').hidden = true;
  $('recipes').hidden = true;
  $('rooms').replaceChildren();
  $('edit-rooms').hidden = true;
  if ($('pin-dialog').open) $('pin-dialog').close();
  showCards([]);
  $('pairing').hidden = false;
}

$('pair-form').addEventListener('submit', async event => {
  event.preventDefault();
  const submit = event.submitter;
  submit.disabled = true;
  try {
    await api('pair', { code: $('pair-code').value });
    $('pair-form').reset();
    location.reload();
  } catch (error) {
    notice(error.message);
  } finally {
    submit.disabled = false;
  }
});

try {
  const { rooms, demo, editor, scoped } = await api('rooms');
  $('edit-rooms').hidden = !editor;
  $('demo').hidden = !demo;
  const navigate = () => {
    if (view.busy) {
      history.replaceState(null, '', '#' + view.room.id);
      return;
    }
    ++recipeRequest;
    resetGroceries();
    musicOutput = 'living-room';
    view.room = scoped ? rooms[0] : rooms.find(room => '#' + room.id === location.hash) ?? rooms[0];
    view.expires = null;
    view.unlocked = false;
    $('access').hidden = true;
    $('recipes').hidden = true;
    $('title').textContent = view.room.name;
    $('query').value = '';
    for (const link of $('rooms').children) {
      if (link.hash === '#' + view.room.id) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    showCards([]);
    notice('');
    void refresh();
  };
  if (!scoped) $('rooms').append(...rooms.map(room => {
    const link = element('a', room.name);
    link.href = '#' + room.id;
    return link;
  }));
  if (!scoped) window.addEventListener('hashchange', navigate);
  navigate();
  setInterval(() => {
    if (view.expires && view.expires <= Date.now()) {
      view.expires = null;
      view.unlocked = false;
      $('access').hidden = true;
      showCards([]);
    }
    if (!view.busy && !document.hidden) void refresh({ background: true });
  }, 2000);
  document.addEventListener('visibilitychange', () => {
    if (!view.busy && !document.hidden) void refresh();
  });
} catch (error) {
  notice(error.message);
}
