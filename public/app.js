const $ = id => document.getElementById(id);
const roomPath = /^\/room\/[a-z0-9][a-z0-9_-]*\/?$/.test(location.pathname) ? location.pathname.replace(/\/$/, '') : '';
if (roomPath) document.querySelector('.brand').href = roomPath;
const view = { generation: 0, room: null, unlocked: false, busy: false, expires: null };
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

async function api(path, body) {
  const response = await fetch(roomPath + '/api/' + path, body && {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await response.json();
  if (response.status === 401 && data.error === 'Pair this browser first.') showPairing();
  if (!response.ok) throw Error(data.error ?? 'Request failed.');
  return data;
}

function notice(text) {
  $('notice').textContent = text;
  $('notice').hidden = !text;
}

function stateLabel(card) {
  if (!card.temperature) return card.state;
  const { current, target, unit } = card.temperature;
  const currentLabel = Number.isFinite(current) ? 'Current ' + current + ' ' + unit + ' · ' : '';
  return currentLabel + 'Target ' + target + ' ' + unit;
}

function showCards(cards) {
  const previous = [...$('cards').children];
  if (previous.length === cards.length && previous.every((node, index) =>
    node.dataset.layout === JSON.stringify([cards[index].label, cards[index].actions, cards[index].temperature?.min, cards[index].temperature?.max, cards[index].temperature?.unit]))) {
    previous.forEach((node, index) => {
      const output = node.querySelector('.state');
      if (output) output.textContent = stateLabel(cards[index]);
      const input = node.querySelector('.target-temperature');
      if (input && !input.matches(':focus') && !input.dataset.edited) input.value = cards[index].temperature.target;
    });
    return;
  }
  $('cards').replaceChildren(...cards.map(card => {
    const node = element('article', null, 'card');
    node.dataset.layout = JSON.stringify([card.label, card.actions, card.temperature?.min, card.temperature?.max, card.temperature?.unit]);
    node.append(element('p', icons[card.kind] ?? 'Device', 'kind'), element('h2', card.label));
    if (card.state !== null) node.append(element('p', stateLabel(card), 'state'));
    const controls = element('div', null, 'buttons');
    for (const action of card.actions) {
      const color = action.input === 'color' ? document.createElement('input') : null;
      if (color) {
        color.type = 'color';
        color.value = '#ffffff';
        color.className = 'light-color';
        color.setAttribute('aria-label', 'Color for ' + card.label);
      }
      const temperature = action.input === 'temperature' && card.temperature ? document.createElement('input') : null;
      if (temperature) {
        temperature.type = 'number';
        temperature.className = 'target-temperature';
        temperature.min = card.temperature.min;
        temperature.max = card.temperature.max;
        temperature.step = 'any';
        temperature.required = true;
        temperature.value = card.temperature.target;
        temperature.setAttribute('aria-label', 'Target temperature for ' + card.label + ' in ' + card.temperature.unit);
        temperature.addEventListener('input', () => { temperature.dataset.edited = 'true'; });
      }
      const triggerButton = button(action.label, async event => {
        if (temperature && !temperature.reportValidity()) return;
        if (view.busy || (action.confirm && !window.confirm(action.label + ' - ' + card.label + '?'))) return;
        const selected = view.room;
        const trigger = event.currentTarget;
        view.busy = true;
        trigger.disabled = true;
        try {
          await api(selected.id + '/actions/' + action.id, { confirmed: action.confirm, ...(color ? { color: color.value } : {}), ...(temperature ? { temperature: temperature.valueAsNumber } : {}) });
          if (temperature) delete temperature.dataset.edited;
          if (selected === view.room) notice('Sent ' + action.label.toLowerCase() + ' request for ' + card.label + '.');
        } catch (error) {
          if (selected === view.room) notice(error.message);
        } finally {
          view.busy = false;
          trigger.disabled = false;
          await refresh();
        }
      }, true);
      if (action.input === 'temperature' && !temperature) {
        triggerButton.disabled = true;
        triggerButton.title = 'A thermostat single setpoint must be available.';
      }
      if (color || temperature) {
        const group = element('div', null, 'color-control');
        group.append(color ?? temperature, triggerButton);
        controls.append(group);
      } else {
        controls.append(triggerButton);
      }
    }
    node.append(controls);
    return node;
  }));
}

async function refresh() {
  const room = view.room;
  if (!room) return;
  const generation = ++view.generation;
  try {
    const data = await api(room.id);
    if (generation !== view.generation) return;
    view.unlocked = data.unlocked;
    view.expires = data.expires;
    $('title').textContent = room.name + (data.unlocked ? ' controls' : '');
    $('access').hidden = !data.protected;
    $('access').textContent = data.unlocked ? 'Lock controls' : 'Protected controls';
    const loadRecipes = data.recipes && $('recipes').hidden;
    $('recipes').hidden = !data.recipes;
    showCards(data.cards);
    if (loadRecipes) void recipes();
  } catch (error) {
    if (generation === view.generation) notice(error.message);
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
    if (!view.busy && !document.hidden) void refresh();
  }, 3000);
  document.addEventListener('visibilitychange', () => {
    if (!view.busy && !document.hidden) void refresh();
  });
} catch (error) {
  notice(error.message);
}
