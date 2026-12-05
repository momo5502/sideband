/* Synthetic Windows/PDB fixture. Analyze it; never execute it in the smoke. */
typedef struct ReviewRecord {
    unsigned int tag;
    unsigned long long value;
    int flags;
} ReviewRecord;

__declspec(noinline) int review_add(ReviewRecord *record, int delta) {
    return (int)record->value + record->flags + delta;
}

void entry(void) {
    ReviewRecord record = {0x534244, 41, 7};
    volatile int result = review_add(&record, 3);
    (void)result;
    for (;;) {}
}
