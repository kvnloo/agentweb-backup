## ENG-3547: The pre-push hook starts only as many jest workers as fit in memory (2026-12-22)

- It used half the cores: 8 workers on Atem, up to 1.55 GB each, on a 9.7 GB machine whose agents' background commands may use only 4 GB. The kernel killed some, and the push failed although no test had failed.
- It now also counts what fits in half of the machine's memory and, on Linux, in the memory the push may still use, including such a limit: at most 3 on Atem, 2 in a 4 GB background command. A machine with enough memory still gets half its cores.
- The hook prints the number it chose. The suites it picks and the pass/fail rule have not changed.
