import { useState } from 'react';
import { ArrowDown, ArrowUp, Settings2 } from 'lucide-react';
import { serviceFull } from '../../lib/format';
import { FAVORITES_KEY, strings, useChoice } from '../../lib/preferences';

const titles = {
  today: '오늘',
  week: '이번 주',
  '30d': '최근 30일',
  limits: '한도 요약',
  services: '서비스 추이',
  top: '인기 모델과 프로젝트',
  facts: '구독 효율과 주요 변화',
};
export type Item = keyof typeof titles;
const defaults = Object.keys(titles) as Item[];
const periods = defaults.slice(0, 3);

function parse(value: unknown) {
  const saved = value as { order?: unknown; hidden?: unknown } | null;
  const order = strings(saved?.order).filter((key): key is Item => defaults.includes(key as Item));
  const hidden = strings(saved?.hidden).filter((key): key is Item => defaults.includes(key as Item));
  return {
    order: [...order, ...defaults.filter((key) => !order.includes(key))],
    hidden: hidden.length === defaults.length ? [] : hidden,
  };
}

export function useOverviewLayout() {
  const [layout, save, temporary] = useChoice('llmOverviewLayout', parse, parse(null));
  const [favorites, pin, limited] = useChoice(FAVORITES_KEY, strings, []);
  const groups = [
    layout.order.filter((id) => periods.includes(id)),
    layout.order.filter((id) => !periods.includes(id)),
  ];
  return {
    groups,
    layout,
    save,
    favorites,
    pin,
    temporary: temporary || limited,
    visible: (id: Item) => !layout.hidden.includes(id),
  };
}

export function OverviewPreferences({
  settings,
  routes,
}: {
  settings: ReturnType<typeof useOverviewLayout>;
  routes: string[];
}) {
  const [open, setOpen] = useState(false);
  const { groups, layout, save, visible, favorites, pin, temporary } = settings;
  const move = (id: Item, to: Item | undefined) => {
    if (to) save({ ...layout, order: layout.order.map((item) => (item === id ? to : item === to ? id : item)) });
  };
  return (
    <details className="text-[12px]" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="inline-flex min-h-8 cursor-pointer items-center gap-1.5 text-[var(--text-secondary)]">
        <Settings2 size={15} /> 개요 편집
      </summary>
      {open && (
        <div className="card mt-2 space-y-3 p-4">
          <p>이 브라우저에만 저장됩니다. {temporary && '저장 공간을 사용할 수 없어 현재 화면에만 적용됩니다.'}</p>
          <div className="grid gap-4 sm:grid-cols-2">
            {groups.map((group, index) => (
              <div key={index}>
                <h3 className="mb-1 font-semibold">{index === 0 ? '기간 카드' : '상세 영역'}</h3>
                {group.map((id, i) => (
                  <div key={id} className="flex items-center gap-2 border-t border-[var(--border)] py-1">
                    <label className="flex flex-1 items-center gap-2">
                      <input
                        type="checkbox"
                        checked={visible(id)}
                        disabled={visible(id) && layout.hidden.length === defaults.length - 1}
                        onChange={() =>
                          save({
                            ...layout,
                            hidden: visible(id) ? [...layout.hidden, id] : layout.hidden.filter((v) => v !== id),
                          })
                        }
                      />
                      {titles[id]}
                    </label>
                    <button
                      type="button"
                      className="btn h-8 w-8"
                      aria-label={titles[id] + ' 위로'}
                      disabled={!i}
                      onClick={() => move(id, group[i - 1])}
                    >
                      <ArrowUp size={15} />
                    </button>
                    <button
                      type="button"
                      className="btn h-8 w-8"
                      aria-label={titles[id] + ' 아래로'}
                      disabled={i === group.length - 1}
                      onClick={() => move(id, group[i + 1])}
                    >
                      <ArrowDown size={15} />
                    </button>
                  </div>
                ))}
              </div>
            ))}
          </div>
          {routes.length > 0 && (
            <div className="space-y-2">
              <h3 className="font-semibold">개요와 한도에서 먼저 볼 서비스·계정</h3>
              <div className="flex flex-wrap gap-2">
                {routes.map((route) => {
                  const active = favorites.includes(route);
                  return (
                    <button
                      key={route}
                      type="button"
                      aria-pressed={active}
                      className={active ? 'btn btn-primary' : 'btn'}
                      onClick={() => pin(active ? favorites.filter((id) => id !== route) : [...favorites, route])}
                    >
                      {serviceFull(route)}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          <button
            type="button"
            className="btn"
            onClick={() => {
              save(parse(null));
              pin([]);
            }}
          >
            개요 기본값 복원
          </button>
        </div>
      )}
    </details>
  );
}
