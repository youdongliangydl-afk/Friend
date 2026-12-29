/** Single calendar grants keep their original names and identity. A second
 * calendar is always an explicit addition, never inferred from a title. */
export const personalCalendarSeparator = '\n个人日历：';
export function calendarNames(scope: string) {
  const names = scope.split(personalCalendarSeparator);
  if (names.length > 2 || new Set(names).size !== names.length ||
      names.some(name => !name || name !== name.trim() || name.length > 160 ||
        /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name)))
    throw Error('日历读取范围无效。请分别填写 macOS 中准确且不重复的日历名称。');
  return names;
}
