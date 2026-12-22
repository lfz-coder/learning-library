import { register } from 'node:module'

register(
  `data:text/javascript,${encodeURIComponent(`
    export async function resolve(specifier, context, nextResolve) {
      try {
        return await nextResolve(specifier, context)
      } catch (err) {
        if ((specifier.startsWith('./') || specifier.startsWith('../')) && !specifier.endsWith('.ts') && !specifier.endsWith('.js')) {
          try {
            return await nextResolve(specifier + '.ts', context)
          } catch {
            return await nextResolve(specifier + '/index.ts', context)
          }
        }
        throw err
      }
    }
  `)}`,
)
