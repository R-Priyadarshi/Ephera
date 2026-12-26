// What the pictures on this page show besides the app itself, drawn for it: two people, two
// photos, a page of a contract, and the map of a trip. How they move is in index.css.

// Every colour that runs from one shade into another: its name, how far it runs across and
// down, and the shades in order. Kept in one place (Shades, below), because most drawings are
// on the page more than once.
const SHADES = [
  ['ana-room', 1, 0.6, '#2a6d84', '#0a2331'],
  ['ana-window', 0, 1, '#e2f6f8', '#83c8d6'],
  ['dev-room', 1, 0.6, '#6d3f22', '#1a100e'],
  ['map-sea', 0, 1, '#bfe3e6', '#9fd2da'],
  ['coast-sky', 0, 1, '#35557a', '#b8748a', '#f0a077', '#ffd9a3'],
  ['coast-sea', 0, 1, '#d98f78', '#5a6f86', '#1d4a60'],
  ['light-sky', 0, 1, '#4f9fbe', '#a9dbe2', '#e6f3ea'],
  ['light-sea', 0, 1, '#3f95a6', '#17566b']
];

export function Shades() {
  return (
    <svg className="shades" aria-hidden="true" focusable="false">
      <defs>
        {SHADES.map(([id, across, down, ...shades]) => (
          <linearGradient key={id} id={id} x1="0" y1="0" x2={across} y2={down}>
            {shades.map((shade, index) => (
              <stop key={index} offset={index / (shades.length - 1)} stopColor={shade} />
            ))}
          </linearGradient>
        ))}
        <radialGradient id="dev-lamp">
          <stop offset="0" stopColor="#ffcf8c" />
          <stop offset="0.4" stopColor="#e89a4c" stopOpacity="0.5" />
          <stop offset="1" stopColor="#e89a4c" stopOpacity="0" />
        </radialGradient>
      </defs>

      {/* coast-1.jpg: the coast at sunset */}
      <symbol id="photo-coast" viewBox="0 0 120 90" preserveAspectRatio="xMidYMid slice">
        <rect width="120" height="90" fill="url(#coast-sky)" />
        <circle cx="80" cy="45" r="8.5" fill="#fff2d2" />
        <path d="M0 50l13-10 9 6 16-19 9 9 6-5 15 18 9-5 13 8 12-4 18 6v8H0z" fill="#7d6282" />
        <path d="M0 55l11-6 14 5 13-8 15 9 13-3 9 4v4H0z" fill="#4e4f6d" />
        <rect y="56" width="120" height="34" fill="url(#coast-sea)" />
        <path d="M70 60h20M74 64.5h13M71 69h11M76 73.5h7" stroke="#ffe6b8" strokeWidth="1.5" strokeLinecap="round" opacity="0.9" />
        <path d="M33 63V46.5l8.5 13.5zM31.5 61.5V51L26 60z" fill="#fbf4e8" />
        <path d="M24 64.5h20.5l-3.5 5H28z" fill="#a63f35" />
        <path d="M0 90V79c14-5 27-4 39 2 9 4.5 20 6 36 9z" fill="#122b3a" />
      </symbol>

      {/* coast-2.jpg: the lighthouse at noon */}
      <symbol id="photo-light" viewBox="0 0 120 90" preserveAspectRatio="xMidYMid slice">
        <rect width="120" height="90" fill="url(#light-sky)" />
        <path d="M14 24q9-8 18 0 10-4 14 4H8q0-4 6-4z" fill="#fff" opacity="0.75" />
        <rect y="58" width="120" height="32" fill="url(#light-sea)" />
        <path d="M120 40c-20 0-32 7-44 9-14 3-16 17-28 25-7 5-16 8-23 16h95z" fill="#4c6b52" />
        <path d="M76 49c-14 3-16 17-28 25-7 5-16 8-23 16h27c6-9 15-12 21-20 5-7 4-15 12-22z" fill="#c9a983" />
        <path d="M84 47l2.5-31h11L100 46z" fill="#fff" />
        <path d="M85.3 31h13.4l.7 8H84.6z" fill="#c8503f" />
        <path d="M86 16l6-7 6 7z" fill="#c8503f" />
      </symbol>
    </svg>
  );
}

export function Photo({ of }) {
  return (
    <svg className="photo" viewBox="0 0 120 90" preserveAspectRatio="xMidYMid slice" focusable="false">
      <use href={`#photo-${of}`} width="120" height="90" />
    </svg>
  );
}

// The two people, by light alone: every part has a side in the light and a side in the shade,
// and no outline. The light comes from the left: from Ana's window, and from Dev's lamp, whose
// drawing is turned round.
const PEOPLE = {
  ana: {
    skin: ['#f6c9a6', '#5d302d', '#9a5c49'],
    lips: ['#ab4a42', '#cc665c', '#5a2326'],
    eyes: ['#fbf1e8', '#a98a80'],
    dark: '#1c0f12',
    room: (
      <>
        <path d="M18 4h27v66H18z" fill="url(#ana-window)" />
        <path d="M30.7 4h1.6v66h-1.6zM18 36.2h27v1.6H18z" fill="#2a6d84" />
      </>
    ),
    behind: (
      <>
        <path d="M81 16.5C63 16.5 54 29 55 47c.6 12-1 22.5-6.2 31.5-.9 1.6-.4 2.8 1.2 3.4 6.5 2.5 13.5 2.9 20 1.1h21c6.5 1.8 14 1.4 20.5-1.1 1.6-.6 2.1-1.8 1.2-3.4-5-9-6.5-19.5-5.7-31.5C108.5 29 99 16.5 81 16.5z" fill="#1f1216" />
        <path d="M81 16.4C62.7 16.4 53.7 29 54.8 47c.6 12-1 22.5-6.2 31.5-.9 1.6-.4 2.8 1.2 3.4 5.5 2.1 11 2.7 16.5 2-3-9-5.5-19-5.5-31z" fill="#744338" />
      </>
    ),
    top: ['M27 124c1-20 16-27.5 36-30.5l18 6 18-6c20 3 35 10.5 36 30.5z', '#dce9ec', '#5e8797'],
    hair: (
      <>
        <path d="M61.5 58C56 41 60.5 26 74 19l-5.5 25c-3 4-5.2 8.4-7 14z" fill="#744338" />
        <path d="M76 16.8c-9 8-12.7 18-10.8 28.7 .8-.7 1.7-1.3 2.8-2 7-4.3 16.5-4 23.2-8.3 2-1.3 3.8-1 5.3 1.1 3.7 5.2 5.7 11.7 6 19.7C109 31 100 12.5 76 16.8z" fill="#1f1216" />
      </>
    )
  },
  dev: {
    skin: ['#dc9b6a', '#40201a', '#6d3e2b'],
    lips: ['#8c4a38', '#b46a53', '#3c1a16'],
    eyes: ['#f1e3d3', '#8f7466'],
    dark: '#140a0b',
    turned: 'translate(160 0) scale(-1 1)',
    room: (
      <>
        <circle cx="28" cy="36" r="46" fill="url(#dev-lamp)" />
        <g className="person-lamp">
          <path d="M18 36h20l6 17H12z" fill="#ffe6bd" />
          <path d="M27 53h2v67h-2z" fill="#5a3218" />
        </g>
      </>
    ),
    behind: (
      <>
        <path d="M63 47c-3.2-2-5.4.5-4.7 4.5.6 3.8 2.7 6.5 5.2 6.5z" fill="#c98757" />
        <path d="M99 47c3.2-2 5.4.5 4.7 4.5-.6 3.8-2.7 6.5-5.2 6.5z" fill="#40201a" />
      </>
    ),
    top: ['M25 124c1-20 17-27.5 37-30.5l19 6 19-6c20 3 36 10.5 37 30.5z', '#3f7076', '#132c34'],
    beard: (
      <>
        <path d="M61.5 52c1.3 5 3 9 6 11.5 3.5-1.2 6-1.3 8.5-.8 1.6.7 3.2 1.1 4.7 1.1s3.2-.4 4.8-1.1c2.5-.5 5-.4 8.5.8 3-2.5 4.7-6.5 6-11.5 0 9-1.8 14.5-5.6 19.5-4 5.2-8.4 8-13.4 8s-9.4-2.8-13.9-8c-3.8-5-5.6-10.5-5.6-19.5z" fill="#2c1812" />
        <path d="M82.5 63.7c1-.2 2-.6 3-1 2.5-.5 5-.4 8.5.8 3-2.5 4.7-6.5 6-11.5.5 9-1.3 14.8-5.3 19.8-4 5.2-8.7 8.2-13.7 8.2 3-5.5 2.3-11 1.5-16.3z" fill="#140b0c" />
      </>
    ),
    hair: (
      <>
        <path d="M61 54.5C55 36 59 22 74 18.4l-6 19.6c-3.6 4.4-5.9 9.6-7 16.5z" fill="#6b4029" />
        <path d="M72.5 18.8c-6 5.6-7.7 12.2-5 18.8 7.5 3.5 19.5 4.3 28.5 1.5 2.8 4 4.4 9 5 15.5C109 28 95 13 72.5 18.8z" fill="#120b0d" />
      </>
    )
  }
};

export function Person({ who }) {
  const { skin, lips, eyes, dark, turned, room, behind, top, beard, hair } = PEOPLE[who];
  return (
    <svg className="person" data-who={who} viewBox="0 0 160 120" preserveAspectRatio="xMidYMid slice" focusable="false">
      <g transform={turned}>
        <rect width="160" height="120" fill={`url(#${who}-room)`} />
        {room}
        <g className="person-head">{behind}</g>
        <path d={top[0]} fill={top[1]} />
        <path d="M81 99l18.5-6c20 3 35.5 10.5 37.5 31H86c2-9 0-18-5-25z" fill={top[2]} />
        <path d="M70 68h22v20c2 3 5 4.5 8 5.5-4 6-11 9.5-19 9.5s-15-3.5-19-9.5c4-1 7-2.5 8-5.5z" fill={skin[0]} />
        <path d="M69.8 67.5h22.4v20.4c2 3 5 4.5 8.1 5.5-4 6.1-11.2 9.8-19.3 9.8 2.5-10-2-17.2-11.2-22.4z" fill={skin[1]} />
        <g className="person-head">
          <path d="M61.5 47c0-14 8-22 19.5-22s19 8 19 22c0 10-2 17-6 22.5-4 5.5-8.5 9-13 9s-9.5-3.5-13.5-9c-4-5.5-6-12.5-6-22.5z" fill={skin[0]} />
          {/* Where the light ends: the forehead, the eye, the ridge and the tip of the nose, the lips, the chin. */}
          <path d="M88 24.8c8.3 2.5 12.4 11 12.4 22.2 0 10-2 17.2-6.1 22.8-4 5.5-8.7 9-13.3 9 2-1.7 3-3.9 2.8-6.3-.2-1.5-.8-2.2-.6-3.5.2-1 .8-1.7.6-2.7-.2-1.2-1.3-1.8-1.3-3 1.9-.1 3.2-.9 3.2-2.4 0-2-2.1-4-2.7-7.4-.5-2.8.6-5.2 1.6-8.2 1.3-4 4-13.3 3.4-20.5z" fill={skin[1]} />
          <path d="M89 58.8c2-1.5 4.6-2.2 7.2-2-.5 4-1.7 7.1-3.9 9.7-1.9-1.9-3.1-4.5-3.3-7.7z" fill={skin[2]} />
          {beard}
          <path d="M66.3 47.3c3.2-2.9 7.4-3.4 11.7-1.4-4.2-.2-7.9.1-11.7 1.4zM86.3 46.3c3.2-1.9 6.7-1.7 9.7.9-3.2-1-6.4-1.2-9.7-.9z" fill={dark} />
          <g className="person-eyes">
            <path d="M68.2 53.3c2.4-2.6 6-2.7 8.6.3-2.7 1.5-5.9 1.5-8.6-.3z" fill={eyes[0]} />
            <path d="M87 53.5c2.4-2.7 5.8-2.7 8.2-.3-2.4 1.8-5.6 1.9-8.2.3z" fill={eyes[1]} />
            <path d="M71 52.8a1.9 1.9 0 0 0 3.8 0 1.9 1.9 0 0 0-3.8 0zM89.1 52.7a1.9 1.9 0 0 0 3.8 0 1.9 1.9 0 0 0-3.8 0z" fill={dark} />
            <circle cx="72" cy="52.6" r="0.45" fill="#fff" />
          </g>
          <path className="person-lids" d="M67.3 53.5c2.5-4 7.5-4.2 10.3.4-3.2-2.5-7-2.7-10.3-.4zM86.5 53.8c2.6-4.2 7-4.3 9.8-.5-3.2-2-6.5-1.9-9.8.5z" fill={dark} />
          <path d="M75.2 68.9c3.6.8 7.7.8 11.3 0-1.3 3-3.4 4.1-5.6 4.1s-4.4-1.1-5.7-4.1z" fill={lips[1]} />
          <path d="M83.9 69.3l2.6-.4c-1.2 2.7-3 3.9-4.9 4.1 1.8-.7 2-2 2.3-3.7z" fill={lips[2]} />
          <path className="person-mouth" d="M76.3 69c3.2.7 6.4.7 9.2 0-1 2.2-2.7 3.1-4.5 3.1s-3.7-.9-4.7-3.1z" fill={dark} />
          <path d="M74.3 69c2-1.7 4-2.6 5.4-2.1.8.3 1.3.3 2 0 1.7-.5 3.5.4 5.5 2.1-4 .9-8.9.9-12.9 0z" fill={lips[0]} />
          <path d="M82.4 66.8c1.5-.2 3 .7 4.8 2.2-1.2.3-2.3.4-3.4.5.2-1-.3-1.9-1.4-2.7z" fill={lips[2]} />
          {hair}
        </g>
      </g>
    </svg>
  );
}

// Moves with the lips of whoever is speaking beside it (data-who).
export function Voice({ who }) {
  return <span className="voice" data-who={who}><i /><i /><i /><i /></span>;
}

// The way there: drawn by the pointer, which then goes to the place it ends at. The same line
// again in index.css is what the pointer follows.
const ROUTE = 'M46 48C70 64 96 40 126 50s40 22 66 12 30-16 52-16';
const SHORE = 'M0 118c26-4 38 8 58 4 22-4 26-24 50-26 25-2 30 18 54 17 28-1 34-26 62-27 30-1 44 18 96 12';

export function TripMap() {
  return (
    <svg className="map" viewBox="0 0 320 180" focusable="false">
      <rect width="320" height="180" fill="#efe9da" />
      <path d={`${SHORE}v82H0z`} fill="url(#map-sea)" />
      <path d={SHORE} fill="none" stroke="#fff" strokeWidth="2.5" opacity="0.8" />
      <path d="M22 0c4 20 22 28 24 48s-10 30-6 52M118 0c-6 18 10 30 8 50s-14 24-12 44M214 0c8 16-4 30 2 48s18 18 16 36M320 40c-30 4-52-6-84 6S180 66 126 50 40 60 0 44" fill="none" stroke="#fff" strokeWidth="3.5" />
      <path d="M58 14h42v22H64zM146 12h50l4 26-46 6zM248 8h48v20l-44 4zM60 62h40l-4 20H62zM150 64l44 4-2 24-34 4z" fill="#dfe6c9" />
      <path d="M172 150q8-4 16 0t16 0M60 156q8-4 16 0t16 0M256 160q8-4 16 0t16 0" fill="none" stroke="#fff" strokeWidth="1.6" opacity="0.7" />
      <path className="map-route" d={ROUTE} pathLength="1" fill="none" stroke="#0f7c98" strokeWidth="4" />
      <circle cx="46" cy="48" r="6" fill="#fff" stroke="#0f7c98" strokeWidth="3" />
      <g className="map-pin">
        <path d="M244 47c-8-10-12-15-12-21a12 12 0 0 1 24 0c0 6-4 11-12 21z" fill="#e2683c" />
        <circle cx="244" cy="26" r="4.5" fill="#fff" />
      </g>
      <g className="map-place">
        <rect x="190" y="104" width="112" height="46" rx="7" fill="#fff" />
        <svg x="197" y="111" width="43" height="32" viewBox="0 0 120 90"><use href="#photo-coast" width="120" height="90" /></svg>
        <rect x="248" y="115" width="44" height="6" rx="3" fill="#1d3345" />
        <rect x="248" y="127" width="31" height="5" rx="2.5" fill="#a9b4bc" />
      </g>
      <g className="map-trace">
        <path className="map-pointer" d="M0 0v17l4.6-4 3 6.8 3.4-1.5-3-6.6 6-.4z" fill="#10151d" stroke="#fff" strokeWidth="1.2" />
      </g>
    </svg>
  );
}

// Page four of the contract: the line in question is marked while both look at it. The pointer
// takes no room in the text and stands at the end of that line, in any language.
export function Page() {
  return (
    <div className="page">
      <p><b>4. Confidentiality</b></p>
      <p>4.1 Each party shall keep confidential all it receives from the other.</p>
      <p>
        4.2 <mark>Neither party shall disclose any of it to a third party.</mark>
        <span><svg viewBox="0 0 14 20" focusable="false"><path d="M1 1v14.8l3.9-3.4 2.7 6.1 3-1.3-2.7-6 5.1-.4z" /></svg></span>
      </p>
      <p>4.3 This duty survives the end of this agreement.</p>
      <p><b>5. Term</b></p>
      <p>5.1 This agreement runs for two years from the date of the last signature.</p>
    </div>
  );
}
