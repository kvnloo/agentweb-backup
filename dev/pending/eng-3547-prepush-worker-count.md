## ENG-3547: The pre-push hook starts only as many jest workers as fit in memory (2026-12-22)

- It used half the cores: 8 workers on Atem, about 1.25 GB each on 9.7 GB. The kernel killed some, and the push failed although no test had failed.
- It now also counts what fits in half the memory and, on Linux, in the memory that is free at that moment: 3 at most on Atem. A machine with enough memory still gets half its cores.
- The hook prints the number it chose. The suites it picks and the pass/fail rule have not changed.
