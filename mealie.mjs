import { HttpError, upstream } from './http-client.mjs';

const uuid = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const validShoppingList = id => typeof id === 'string' && uuid.test(id);
const listsPath = '/api/households/shopping/lists';
const itemsPath = '/api/households/shopping/items';

export function createMealieGroceries(env, demo) {
  const request = !demo && upstream(env.MEALIE_URL,
    env.MEALIE_GROCERY_TOKEN && 'Bearer ' + env.MEALIE_GROCERY_TOKEN, 'Mealie groceries', {
      errors: { 401: 'Mealie rejected the grocery credential.', 403: 'Mealie denied grocery access.',
        404: 'The Mealie list or item no longer exists.' },
    });
  if (!request) return null;
  const getList = async id => {
    if (!validShoppingList(id)) throw new HttpError(404, 'Grocery list not found.');
    const list = await request(listsPath + '/' + id);
    if (list.id !== id || !Array.isArray(list.listItems)) throw new HttpError(502, 'Mealie returned an invalid grocery list.');
    return list;
  };
  return {
    async lists() {
      const lists = [];
      for (let page = 1; ; page++) {
        const result = await request(listsPath + '?page=' + page + '&perPage=50');
        const entries = Array.isArray(result) ? result : result.items;
        if (!Array.isArray(entries)) throw new HttpError(502, 'Mealie returned invalid shopping lists.');
        lists.push(...entries.filter(list => validShoppingList(list.id))
          .map(({ id, name }) => ({ id, name: name || 'Unnamed shopping list' })));
        if (!(page < result.total_pages) || !entries.length) return lists;
      }
    },
    async read(id) {
      const list = await getList(id);
      return { name: list.name, items: list.listItems.filter(item => validShoppingList(item.id))
        .map(item => ({ id: item.id, label: item.display || item.note || item.food?.name || 'Unnamed item',
          checked: Boolean(item.checked) })) };
    },
    async add(id, note) {
      if (typeof note !== 'string' || !note.trim() || note.trim().length > 200) {
        throw new HttpError(400, 'Enter an item name of 1–200 characters.');
      }
      await request(itemsPath, { shoppingListId: id, note: note.trim(), quantity: 1, checked: false });
    },
    async check(id, itemId, checked, authorize) {
      if (!validShoppingList(itemId)) throw new HttpError(404, 'Grocery item not found.');
      if (typeof checked !== 'boolean') throw new HttpError(400, 'Choose whether the item is checked.');
      const item = (await getList(id)).listItems.find(entry => entry.id === itemId);
      if (!item || item.shoppingListId !== id) throw new HttpError(404, 'Grocery item not found on this list.');
      authorize();
      if (item.checked !== checked) {
        await request(itemsPath + '/' + itemId, { ...item, checked }, 'PUT');
      }
    },
    async clear(id, authorize) {
      const { listItems } = await getList(id);
      const ids = listItems.filter(item => item.shoppingListId === id && validShoppingList(item.id))
        .map(item => item.id);
      if (ids.length !== listItems.length) throw new HttpError(502, 'Mealie returned invalid grocery items.');
      for (let start = 0; start < ids.length; start += 50) {
        authorize();
        const params = new URLSearchParams();
        for (const itemId of ids.slice(start, start + 50)) params.append('ids', itemId);
        const result = await request(itemsPath + '?' + params, undefined, 'DELETE');
        if (result?.error) throw new HttpError(502, 'Mealie could not remove all items.');
      }
    },
    async addRecipe(id, recipeId) {
      if (!validShoppingList(recipeId)) throw new HttpError(502, 'Mealie did not return a valid recipe ID.');
      await request(listsPath + '/' + id + '/recipe/' + recipeId, { recipeIncrementQuantity: 1 });
    },
  };
}

const slug = /^[a-z0-9][a-z0-9_-]*$/;

export function createMealie(env, demo) {
  const request = demo ? null : upstream(env.MEALIE_URL, env.MEALIE_TOKEN && 'Bearer ' + env.MEALIE_TOKEN, 'Mealie');
  if (!demo && !request) return null;

  return async (id, searchParams) => {
    if (!id) {
      const page = Number(searchParams.get('page') ?? 1);
      if (!Number.isSafeInteger(page) || page < 1 || page > 10000) throw new HttpError(400, 'Invalid page.');
      const query = (searchParams.get('q') ?? '').slice(0, 100);
      const params = new URLSearchParams({ page: String(page), perPage: '20', search: query });
      const data = demo
        ? { items: 'tomato toast'.includes(query.toLowerCase()) ? [{ slug: 'tomato-toast', name: 'Tomato Toast' }] : [], total_pages: 1 }
        : await request('/api/recipes?' + params);
      return {
        items: (data.items ?? []).filter(recipe => slug.test(recipe.slug))
          .map(({ slug, name }) => ({ slug, name })),
        more: page < data.total_pages,
      };
    }
    if (!slug.test(id)) throw new HttpError(404, 'Recipe not found.');
    if (demo && id !== 'tomato-toast') throw new HttpError(404, 'Recipe not found.');
    const recipe = demo ? {
      name: 'Tomato Toast',
      description: 'A quick lunch.',
      recipeIngredient: [{ display: 'Bread, tomatoes, olive oil and salt' }],
      recipeInstructions: [{ text: 'Toast the bread. Add sliced tomato, oil and salt.' }],
    } : await request('/api/recipes/' + id);
    return {
      id: recipe.id, name: recipe.name, description: recipe.description,
      ingredients: (recipe.recipeIngredient ?? []).map(item => item.display || item.note).filter(Boolean),
      steps: (recipe.recipeInstructions ?? []).map(item => item.text).filter(Boolean),
    };
  };
}
