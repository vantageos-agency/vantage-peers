// Comment-tolerant door-call matchers: a door literal may follow `// ...` lines and
// `/* ... */` blocks after the opening parenthesis. Exported so a fixture can reach
// the comment branch (task k17c9jv7c6mh28rarcg7q9h8458kdy74).
export const KB_DOOR_CALL =
	/convex\.(?:mutation|action)\(\s*(?:\/\/[^\n]*\s*|\/\*[\s\S]*?\*\/\s*)*"([A-Za-z0-9_]+):([A-Za-z0-9_]+)"/g;
export const TOOLS_DOOR_CALL =
	/convex\.(?:mutation|query|action)\(\s*(?:\/\/[^\n]*\s*|\/\*[\s\S]*?\*\/\s*)*"([A-Za-z0-9_]+):([A-Za-z0-9_]+)"/g;
