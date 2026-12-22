import { HttpError, upstream } from './http-client.mjs';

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
      name: recipe.name, description: recipe.description,
      ingredients: (recipe.recipeIngredient ?? []).map(item => item.display || item.note).filter(Boolean),
      steps: (recipe.recipeInstructions ?? []).map(item => item.text).filter(Boolean),
    };
  };
}
