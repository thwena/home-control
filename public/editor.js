import { confirmAction } from './confirm.js';

const $ = id => document.getElementById(id);
let rooms;
let catalog;
let revision;
let selected = 0;
let dirty = false;

function node(tag, label) {
  const element = document.createElement(tag);
  if (label !== undefined) element.textContent = label;
  return element;
}

function control(label, click) {
  const button = node('button', label);
  button.type = 'button';
  button.className = 'secondary';
  button.addEventListener('click', click);
  return button;
}

function notice(message) {
  $('notice').textContent = message;
  $('notice').hidden = !message;
}

async function api(path, method = 'GET', data) {
  const response = await fetch('/api/editor/' + path, {
    method, headers: { 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) {
    const error = Error(result.error);
    error.status = response.status;
    throw error;
  }
  return result;
}

function field(label, input) {
  const wrapper = node('label', label);
  wrapper.className = 'editor-field';
  wrapper.append(input);
  return wrapper;
}

function textField(label, object, key, required = false) {
  const input = node('input');
  input.value = object[key] ?? '';
  input.required = required;
  input.addEventListener('input', () => {
    const value = input.value.trim();
    if (value || required) object[key] = value;
    else delete object[key];
    dirty = true;
  });
  return field(label, input);
}

function choose(label, options, value, change) {
  const select = node('select');
  for (const [id, name] of options) {
    const option = node('option', name);
    option.value = id;
    select.append(option);
  }
  select.value = value;
  select.addEventListener('change', () => change(select.value));
  return field(label, select);
}

function checkbox(label, object, key) {
  const input = node('input');
  input.type = 'checkbox';
  input.checked = Boolean(object[key]);
  input.addEventListener('change', () => {
    object[key] = input.checked;
    dirty = true;
  });
  const wrapper = node('label');
  wrapper.className = 'editor-check';
  wrapper.append(input, document.createTextNode(label));
  return wrapper;
}

function row(...elements) {
  const section = node('div');
  section.className = 'editor-row';
  section.append(...elements);
  return section;
}

function move(items, from, to) {
  items.splice(to, 0, items.splice(from, 1)[0]);
  dirty = true;
  render();
}

function remove(items, index) {
  items.splice(index, 1);
  dirty = true;
  render();
}

function order(items, index, label) {
  const up = control('Move up', () => move(items, index, index - 1));
  const down = control('Move down', () => move(items, index, index + 1));
  up.disabled = index === 0;
  down.disabled = index === items.length - 1;
  return row(up, down, control('Remove ' + label, () => remove(items, index)));
}

function uniqueId(existing, prefix) {
  let n = 1;
  while (existing.has(prefix + '-' + n)) n++;
  return prefix + '-' + n;
}

function renderAction(card, action, index, display) {
  const article = node('div');
  article.className = 'editor-action';
  article.append(row(textField('Button label', action, 'label', true)));
  if (display) {
    article.append(row(choose('Display command', catalog.displayCommands.map(command => [command, command]),
      action.command, value => {
        action.command = value;
        if (value !== 'select') delete action.layout;
        if (!value.startsWith('camera.') && value !== 'announcement.show') delete action.widget;
        if (value !== 'announcement.show') delete action.message;
        dirty = true;
        render();
      }),
      ...(action.command === 'select' ? [textField('Layout name', action, 'layout', true)] : []),
      ...(action.command.startsWith('camera.') || action.command === 'announcement.show'
        ? [textField('Widget ID', action, 'widget', true)] : []),
      ...(action.command === 'announcement.show' ? [textField('Message', action, 'message', true)] : [])));
  } else {
    const choices = new Set([...catalog.haServices, action.service].filter(Boolean));
    article.append(row(
      choose('HA action', [...choices].map(service => [service, service]), action.service,
        value => {
          action.service = value;
          if (value !== 'media_player.play_media') { delete action.mediaUri; delete action.preRoll; }
          if (value === 'climate.set_temperature') action.input = 'temperature';
          else if (value !== 'light.turn_on') delete action.input;
          dirty = true;
          render();
        }),
      textField(card.entity ? 'Target override' : 'Target entity ID', action, 'target'),
    ));
  }
  if (!display && action.service === 'media_player.play_media') {
    article.append(row(textField('Music Assistant media URI', action, 'mediaUri', true),
      checkbox('Wake Living Room TV before playback', action, 'preRoll')));
  }
  if (!display && action.service === 'light.turn_on') {
    article.append(row(choose('Light control', [['', 'Button only'], ['color', 'Color picker with Apply button'], ['white', 'White Kelvin slider'], ['brightness', 'Brightness slider']],
      action.input ?? '', value => {
        if (value) action.input = value;
        else delete action.input;
        dirty = true;
      })));
  }
  article.append(row(checkbox('Require PIN', action, 'private'), checkbox('Confirm action', action, 'confirm')));
  article.append(order(card.actions, index, 'button'));
  return article;
}

function renderCard(room, card, index) {
  const article = node('article');
  article.className = 'card editor-card';
  const display = card.module === 'home-display';
  const integration = choose('Integration', [
    ['home-assistant', 'Home Assistant'], ['home-display', 'Home Display'],
  ], card.module ?? 'home-assistant', async value => {
    if (card.actions.length && !await confirmAction('Switch integration and clear the buttons on this card?', {
      title: 'Switch integration', confirmLabel: 'Switch and clear',
    })) {
      render();
      return;
    }
    card.module = value;
    card.actions = [];
    delete card.entity;
    delete card.display;
    delete card.wholeHouseEntity;
    dirty = true;
    render();
  });
  article.append(node('h2', 'Card ' + (index + 1)),
    row(textField('Card label', card, 'label', true), integration, textField('Category', card, 'kind')));
  if (display) {
    const targets = [['', 'Choose a display'], ...catalog.displays.map(({ id, label }) => [id, label])];
    article.append(row(choose('Home Display target', targets, card.display ?? '',
      value => { card.display = value; dirty = true; })));
  } else {
    article.append(row(textField('HA state entity ID', card, 'entity')));
    if (card.kind === 'music') {
      const positions = [
        ['first', 'Before all buttons'],
        ...card.actions.map(action => ['after:' + action.id, 'After ' + (action.label || action.id)]),
        ['last', 'After all buttons'],
      ];
      const position = card.musicBrowsePosition ?? 'first';
      article.append(row(textField('Whole house group entity ID', card, 'wholeHouseEntity'),
        choose('Browse button position', positions,
          positions.some(([value]) => value === position) ? position : 'last', value => {
            card.musicBrowsePosition = value;
            dirty = true;
          })));
    }
  }
  article.append(checkbox('Protect the entire card with the room PIN', card, 'private'));
  for (const [index, action] of card.actions.entries()) {
    article.append(renderAction(card, action, index, display));
  }
  article.append(row(control('Add button', () => {
    const id = uniqueId(new Set(room.cards.flatMap(card => card.actions.map(action => action.id))), 'button');
    card.actions.push(display ? { id, label: '', command: 'select' }
      : { id, label: '', service: 'light.turn_on' });
    dirty = true;
    render();
  })), order(room.cards, index, 'card'));
  return article;
}

function render() {
  selected = Math.min(selected, rooms.length - 1);
  const room = rooms[selected];
  const removeRoom = control('Remove room', () => remove(rooms, selected));
  removeRoom.disabled = rooms.length === 1;
  const shoppingLists = (catalog.shoppingLists ?? []).map(({ id, name }) => [id, name]);
  if (room.groceryList && !shoppingLists.some(([id]) => id === room.groceryList)) {
    shoppingLists.push([room.groceryList, 'Saved shopping list']);
  }
  const groceryList = choose('Mealie grocery list', [['', 'No grocery card'], ...shoppingLists],
    room.groceryList ?? '', value => {
      if (value) room.groceryList = value;
      else delete room.groceryList;
      dirty = true;
    });
  $('room').replaceChildren(
    row(choose('Room', rooms.map((entry, index) => [String(index), entry.name || entry.id]), String(selected),
      value => { selected = Number(value); render(); }),
    control('Add room', () => {
      const id = uniqueId(new Set(rooms.map(entry => entry.id)), 'room');
      rooms.push({ id, name: 'New room', cards: [] });
      selected = rooms.length - 1;
      dirty = true;
      render();
    }), removeRoom),
    row(textField('Room name', room, 'name', true), textField('Room URL ID', room, 'id', true),
      checkbox('Show recipes', room, 'recipes')),
    row(groceryList),
    ...(catalog.groceryError ? [node('p', catalog.groceryError)] : []),
  );
  $('room-cards').replaceChildren(...room.cards.map((card, index) => renderCard(room, card, index)));
}

async function load() {
  const result = await api('rooms');
  ({ rooms, catalog, revision } = result);
  $('editor-sign-in').hidden = true;
  $('editor-form').hidden = false;
  render();
}

$('editor-sign-in').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  try {
    await api('session', 'POST', { password: form.elements.password.value });
    form.reset();
    if (dirty && rooms) {
      $('editor-sign-in').hidden = true;
      notice('Signed in. Save your draft when ready.');
    } else {
      await load();
      notice('');
    }
  } catch (error) {
    notice(error.message);
  }
});
$('add-card').addEventListener('click', () => {
  rooms[selected].cards.push({ label: '', actions: [] });
  dirty = true;
  render();
});
$('add-music-card').addEventListener('click', () => {
  const room = rooms[selected];
  const ids = new Set(room.cards.flatMap(card => card.actions.map(action => action.id)));
  const controls = [
    ['Play / Pause', 'media_play_pause'], ['Previous', 'media_previous_track'],
    ['Next', 'media_next_track'], ['Shuffle', 'shuffle_set'], ['Volume down', 'volume_down'], ['Volume up', 'volume_up'],
  ];
  const actions = controls.map(([label, service]) => {
    const id = uniqueId(ids, service.replaceAll('_', '-'));
    ids.add(id);
    return { id, label, service: 'media_player.' + service };
  });
  room.cards.push({ label: 'Music', kind: 'music', actions });
  dirty = true;
  render();
});
$('editor-form').addEventListener('submit', async event => {
  event.preventDefault();
  $('save').disabled = true;
  const draft = structuredClone(rooms);
  try {
    const result = await api('rooms', 'POST', { rooms: draft, revision });
    revision = result.revision;
    dirty = JSON.stringify(draft) !== JSON.stringify(rooms);
    notice(dirty ? 'Saved the submitted changes. You still have unsaved edits.' : 'Rooms saved.');
  } catch (error) {
    notice(error.message);
    if (error.status === 401) $('editor-sign-in').hidden = false;
  } finally {
    $('save').disabled = false;
  }
});
$('sign-out').addEventListener('click', async () => {
  if (dirty && !await confirmAction('Discard unsaved edits and sign out?', {
    title: 'Sign out', confirmLabel: 'Discard and sign out',
  })) return;
  try {
    await api('session', 'DELETE');
    dirty = false;
    rooms = undefined;
    $('editor-form').hidden = true;
    $('editor-sign-in').hidden = false;
    notice('Signed out.');
  } catch (error) {
    notice(error.message);
  }
});
window.addEventListener('beforeunload', event => {
  if (dirty) event.preventDefault();
});
try {
  await load();
} catch (error) {
  if (error.message === 'Pair this browser first.') {
    notice('Pair this browser from the Home Control dashboard first.');
  } else if (error.status === 401) {
    $('editor-sign-in').hidden = false;
  } else {
    notice(error.message);
  }
}
