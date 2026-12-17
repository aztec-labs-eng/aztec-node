// See https://github.com/DefinitelyTyped/DefinitelyTyped/pull/64936/files
declare namespace jest {
  /**
   * Replaces property on an object with another value.
   *
   * @remarks
   * For mocking functions, and 'get' or 'set' accessors, use `jest.spyOn()` instead.
   */
  function replaceProperty<T extends {}, K extends keyof T>(obj: T, key: K, value: T[K]): ReplaceProperty<T[K]>;

  interface Expect {
    /** Registers custom equality testers. Missing from `@types/jest`, but declared by the `expect` package. */
    addEqualityTesters(testers: EqualityTester[]): void;
  }

  /** Compares two values, or returns undefined to leave the comparison to the next tester. */
  type EqualityTester = (a: unknown, b: unknown) => boolean | undefined;
}

/** Testers registered before `expect` is available, which the jest setup file hands to `expect.addEqualityTesters`. */
declare var __extraEqualityTesters: jest.EqualityTester[] | undefined;
