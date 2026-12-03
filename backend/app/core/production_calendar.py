"""Working dates in the Russian production calendar used by the CRM."""

from datetime import date, timedelta

ONE_DAY = timedelta(days=1)

# Same published dates as the frontend wave calendar in lib/productionCalendar.ts.
HOLIDAYS = frozenset(map(date.fromisoformat, """
    2026-01-01 2026-01-02 2026-01-03 2026-01-04 2026-01-05 2026-01-06
    2026-01-07 2026-01-08 2026-01-09 2026-01-10 2026-01-11 2026-02-23
    2026-03-09 2026-05-01 2026-05-11 2026-06-12 2026-11-04 2026-12-31
    2027-01-01 2027-01-02 2027-01-03 2027-01-04 2027-01-05 2027-01-06
    2027-01-07 2027-01-08 2027-01-09 2027-01-10 2027-02-22 2027-02-23
    2027-03-08 2027-05-03 2027-05-10 2027-06-14 2027-11-04 2027-11-05 2027-12-31
""".split()))
WORKING_WEEKENDS = frozenset({date(2027, 2, 20)})


def is_workday(day: date) -> bool:
    return day not in HOLIDAYS and (day.weekday() < 5 or day in WORKING_WEEKENDS)


def elapsed_workdays(start: date, today: date) -> int:
    """Count working dates after the start date through today."""
    if start >= today:
        return 0
    weeks, remainder = divmod((today - start).days, 7)
    weekdays = weeks * 5 + sum((start.weekday() + offset) % 7 < 5 for offset in range(1, remainder + 1))
    holidays = sum(start < day <= today and day.weekday() < 5 for day in HOLIDAYS)
    transferred = sum(start < day <= today for day in WORKING_WEEKENDS)
    return weekdays - holidays + transferred


def workday_cutoff(today: date, minimum: int) -> date:
    """Latest starting date with at least the requested number of elapsed workdays."""
    while minimum > 0:
        if is_workday(today):
            minimum -= 1
        today -= ONE_DAY
    return today
