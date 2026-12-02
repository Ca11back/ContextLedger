const paths = {
  sessions: 'M4 4h16v12H9l-5 4z M8 8h8 M8 11h5',
  chart: 'M4 19h16 M7 15v-4 M12 15V5 M17 15V8',
  requests: 'M7 3h8l4 4v14H7z M14 3v5h5 M10 12h6 M10 16h5',
  collapse: 'M3 4h18v16H3z M9 4v16 M16 9l-3 3 3 3',
  expand: 'M3 4h18v16H3z M9 4v16 M14 9l3 3-3 3',
  filter: 'M3 7h10m4 0h4 M3 17h4m4 0h10 M13 4v6 M8 14v6',
  human: 'M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M4 21v-2a8 8 0 0 1 16 0v2',
  key: 'M14 4a5 5 0 1 1-3 9l-7 7H2v-3l7-7a5 5 0 0 1 5-6z M15 8h.1',
  refresh: 'M20 7v5h-5 M20 12a8 8 0 1 0-2.34 5.66',
  down: 'm6 9 6 6 6-6',
  right: 'm9 5 7 7-7 7',
  left: 'm15 5-7 7 7 7',
  close: 'm6 6 12 12 M18 6 6 18',
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14 M20 20l-3.5-3.5',
  fork: 'M6 3v12 M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6 M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6 M18 9a9 9 0 0 1-9 9',
  agent: 'M12 3v3 M5 9h14v10H5z M9 13h.01 M15 13h.01 M9 17h6',
  copy: 'M9 9h11v11H9z M5 15H4V4h11v1',
};
export type IconName = keyof typeof paths;
export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return (
    <svg
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={paths[name]} />
    </svg>
  );
}
