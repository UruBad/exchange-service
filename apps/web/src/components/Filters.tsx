import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';

export type Choice = {
  name: string;
  label: string;
  options: readonly (readonly [value: string, label: string])[];
  /** What no choice means. */
  otherwise?: string;
};

/** The address holds the filters, so that they outlive a reload and a login. */
export function useFilters(choices: readonly Choice[], search = false) {
  const [params] = useSearchParams();
  const names = [...(search ? ['q'] : []), ...choices.map((c) => c.name)];
  const given = names.flatMap((name) => {
    const value = params.get(name);
    return value ? [[name, value]] : [];
  });
  return { query: new URLSearchParams(given).toString(), filtered: given.length > 0 };
}

export function Filters({ choices, search }: { choices: readonly Choice[]; search?: string }) {
  const [params, setParams] = useSearchParams();
  return (
    <search className="filters">
      {search ? <Search placeholder={search} /> : null}
      {choices.map(({ name, label, options, otherwise = 'Все' }) => (
        <div className="field" key={name}>
          <label htmlFor={name}>{label}</label>
          <select
            id={name}
            value={params.get(name) ?? ''}
            onChange={(e) =>
              setParams((p) => withParam(p, name, e.target.value), { replace: true })
            }
          >
            <option value="">{otherwise}</option>
            {options.map(([value, text]) => (
              <option key={value} value={value}>
                {text}
              </option>
            ))}
          </select>
        </div>
      ))}
    </search>
  );
}

function Search({ placeholder }: { placeholder: string }) {
  const [params, setParams] = useSearchParams();
  const q = params.get('q') ?? '';
  const [text, setText] = useState(q);
  const applied = useRef(q);

  useEffect(() => {
    if (text === applied.current) return;
    const timer = setTimeout(() => {
      applied.current = text;
      setParams((p) => withParam(p, 'q', text), { replace: true });
    }, 300);
    return () => clearTimeout(timer);
  }, [text, setParams]);
  useEffect(() => {
    if (q === applied.current) return;
    applied.current = q; // changed by navigation, not by typing
    setText(q);
  }, [q]);

  return (
    <div className="field">
      <label htmlFor="q">Поиск</label>
      <input
        id="q"
        type="search"
        maxLength={200}
        placeholder={placeholder}
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
    </div>
  );
}

function withParam(params: URLSearchParams, name: string, value: string) {
  const next = new URLSearchParams(params);
  if (value) next.set(name, value);
  else next.delete(name);
  return next;
}
