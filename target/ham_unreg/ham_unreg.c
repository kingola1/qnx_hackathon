/*
 * ham_unreg -- remove the Interlink HAM entities (rollback to interlink_sup).
 *
 * Build:  ntox86_64-gcc -o ham_unreg ham_unreg.c -lham
 */
#include <ha/ham.h>

int main(void)
{
    ham_detach_name(0, "interlink_sensor_srv", 0);
    ham_detach_name(0, "interlink_proxy", 0);
    return 0;
}
