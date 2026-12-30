import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { computed, toValue, type MaybeRefOrGetter } from 'vue';
import { toast } from 'vue-sonner';
import { get } from './api';
/** Fetches a path and refetches it on an interval. The path is the cache key. */
export function useGet<T = any>(path: MaybeRefOrGetter<string | null>, every?: MaybeRefOrGetter<number | false>) {
  return useQuery<T>({
    queryKey: computed(() => ['get', toValue(path)]),
    queryFn: () => get<T>(toValue(path)!),
    enabled: computed(() => !!toValue(path)),
    refetchInterval: computed(() => toValue(every) ?? false) as never,
    placeholderData: (p: any) => p,
  });
}
/** Runs a change, refreshes what is on screen, and reports the result. */
export function useAction<V = void, R = any>(
  fn: (v: V) => Promise<R>,
  o: { done?: string | ((r: R) => string); then?: (r: R, v: V) => void } = {},
) {
  const client = useQueryClient();
  return useMutation<R, Error, V>({
    mutationFn: fn,
    onSuccess: async (r, v) => {
      if (o.done) toast.success(typeof o.done === 'string' ? o.done : o.done(r));
      o.then?.(r, v);
      await client.invalidateQueries({ queryKey: ['get'] });
    },
    onError: (e) => {
      toast.error(e.message);
    },
  });
}
export const isBusy = (s?: string) => !!s && !['ACTIVE', 'FAILED', 'CANCELLED', 'STOPPED'].includes(s);
