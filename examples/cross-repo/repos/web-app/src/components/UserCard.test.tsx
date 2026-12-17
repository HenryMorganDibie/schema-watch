// Test mocks mention endpoints without consuming them, so the indexer skips this file.
global.fetch = jest.fn(() => Promise.resolve({ json: () => ({ userId: "u1" }) })) as never;
fetch("/api/users/1");
