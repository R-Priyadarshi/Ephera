// Line icons drawn for this page on a 24-unit grid, stroked in the accent colour by CSS.
const ICONS = {
  lock: (
    <>
      <path d="M7.5 11V8a4.5 4.5 0 0 1 9 0v3" />
      <path d="M6.5 11h11a1.5 1.5 0 0 1 1.5 1.5v6a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 18.5v-6A1.5 1.5 0 0 1 6.5 11z" />
      <path d="M12 14.5v2.5" />
    </>
  ),
  vanish: (
    <>
      <circle cx="12" cy="12" r="8" strokeDasharray="2.6 3" />
      <circle cx="12" cy="12" r="1.6" />
    </>
  ),
  both: (
    <>
      <path d="M4 8.5h15M15.5 5l3.5 3.5-3.5 3.5" />
      <path d="M20 15.5H5M8.5 12 5 15.5 8.5 19" />
    </>
  ),
  tabs: (
    <>
      <path d="M4 9.5A1.5 1.5 0 0 1 5.5 8h10A1.5 1.5 0 0 1 17 9.5v8a1.5 1.5 0 0 1-1.5 1.5h-10A1.5 1.5 0 0 1 4 17.5z" />
      <path d="M4 11.5h13M7.5 5h11A1.5 1.5 0 0 1 20 6.5V15" />
    </>
  ),
  reconnect: (
    <>
      <path d="M19.5 12a7.5 7.5 0 0 1-13.3 4.8M4.5 12a7.5 7.5 0 0 1 13.3-4.8" />
      <path d="M18 3.5v4h-4M6 20.5v-4h4" />
    </>
  ),
  devices: (
    <>
      <path d="M5 15.5V7.5A1.5 1.5 0 0 1 6.5 6h8A1.5 1.5 0 0 1 16 7.5M3 18.5h10" />
      <path d="M17 10h2.5a1.5 1.5 0 0 1 1.5 1.5v6a1.5 1.5 0 0 1-1.5 1.5H17a1.5 1.5 0 0 1-1.5-1.5v-6A1.5 1.5 0 0 1 17 10z" />
    </>
  ),
  noaccount: (
    <>
      <circle cx="12" cy="8" r="3.5" />
      <path d="M5.5 19.5a6.5 6.5 0 0 1 13 0M4 4l16 16" />
    </>
  ),
  laptop: (
    <>
      <path d="M5 15.5v-9A1.5 1.5 0 0 1 6.5 5h11A1.5 1.5 0 0 1 19 6.5v9" />
      <path d="M2.5 18.5h19M3.5 18.5l1.5-3h14l1.5 3" />
    </>
  ),
  phone: (
    <>
      <path d="M8.5 3h7A1.5 1.5 0 0 1 17 4.5v15a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 7 19.5v-15A1.5 1.5 0 0 1 8.5 3z" />
      <path d="M11 18h2" />
    </>
  ),
  tablet: (
    <>
      <path d="M6.5 3h11A1.5 1.5 0 0 1 19 4.5v15a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 19.5v-15A1.5 1.5 0 0 1 6.5 3z" />
      <path d="M11 18h2" />
    </>
  ),
  desktop: (
    <>
      <path d="M4.5 4h15A1.5 1.5 0 0 1 21 5.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 14.5v-9A1.5 1.5 0 0 1 4.5 4z" />
      <path d="M12 16v4M8.5 20h7" />
    </>
  ),
  server: (
    <>
      <path d="M5.5 4h13A1.5 1.5 0 0 1 20 5.5v3A1.5 1.5 0 0 1 18.5 10h-13A1.5 1.5 0 0 1 4 8.5v-3A1.5 1.5 0 0 1 5.5 4zM5.5 14h13a1.5 1.5 0 0 1 1.5 1.5v3a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5v-3A1.5 1.5 0 0 1 5.5 14z" />
      <path d="M7.5 7h2M7.5 17h2" />
    </>
  ),
  message: (
    <>
      <path d="M5.5 4.5h13A1.5 1.5 0 0 1 20 6v8.5a1.5 1.5 0 0 1-1.5 1.5h-7L7 19.5V16H5.5A1.5 1.5 0 0 1 4 14.5V6a1.5 1.5 0 0 1 1.5-1.5z" />
      <path d="M8 8.75h8M8 11.75h5" />
    </>
  ),
  call: (
    <>
      <path d="M12 3.5A2.5 2.5 0 0 1 14.5 6v5a2.5 2.5 0 0 1-5 0V6A2.5 2.5 0 0 1 12 3.5z" />
      <path d="M6.5 11a5.5 5.5 0 0 0 11 0M12 16.5v4M9 20.5h6" />
    </>
  ),
  screen: (
    <>
      <path d="M4.5 4h15A1.5 1.5 0 0 1 21 5.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 14.5v-9A1.5 1.5 0 0 1 4.5 4z" />
      <path d="M12 12.5v-5M9.75 9.75 12 7.5l2.25 2.25M12 16v4M8.5 20h7" />
    </>
  )
};

export default function Icon({ name, small = false }) {
  return (
    <span className={small ? 'landing-icon landing-icon-small' : 'landing-icon'} aria-hidden="true">
      <svg viewBox="0 0 24 24" focusable="false">{ICONS[name]}</svg>
    </span>
  );
}
