package com.severin.sumoer;
import org.junit.Test;
import static org.junit.Assert.*;
import java.net.URI;
import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.security.cert.*;
public class LanTlsPolicyTest {
    private static final String CERT = "-----BEGIN CERTIFICATE-----\nMIIDFDCCAfygAwIBAgIUa/6EeF6o66TZRjY5GluOLcsY3GswDQYJKoZIhvcNAQEL\nBQAwGzEZMBcGA1UEAwwQc3Vtb2VyLXRlc3Qtb25seTAeFw0yNjEwMTkwNTM3MjZa\nFw0zNjEwMTYwNTM3MjZaMBsxGTAXBgNVBAMMEHN1bW9lci10ZXN0LW9ubHkwggEi\nMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQCfg4oyxxbhxM7XiFzu0e2IkyJg\niuiP0bjv6chH3K1Eh0EKrvyygBE3xlP0r1kmSeFdidNVLhXQX5OwPQdsF1y9FDNj\nkVmkE2z93QCzld+nZ1qlX996qr5Ad6uNC/VJRGQuIA+HHjOANcKE5Wnd9At5BUKb\nL1udsRBRLME08Y8pwQ1vdc3geX5rqI+jTi5aCZUhkZ21LLXd158jZ1lzJnm4fZQF\nSrj57HinbZnvTEMNkw+w4g/j2Vy1Zxfevj4IUPaG/hmA0iz4VQ2hMol3hgxn8eYF\nprVjqQoOb9NdJAGSPm/zCxx0Pso568E3ClWYFZZXVJZJndVpwuMHqM1+9TQjAgMB\nAAGjUDBOMB0GA1UdDgQWBBS1ZdbA6h/k1czNQAyV5kOxrnJFxzAfBgNVHSMEGDAW\ngBS1ZdbA6h/k1czNQAyV5kOxrnJFxzAMBgNVHRMBAf8EAjAAMA0GCSqGSIb3DQEB\nCwUAA4IBAQCQSR4qicwLQeUrvDuJQNqGEpvNEQYkah5lYOR62eCVkp22A8TQ4pyF\nqU4MlOlR9S9VPUYtQ6CYACgfxq+V8IWBOz847fi4VU+I7psy9iybo27J5KExoY3a\neobSrxW4qelT1VsUwHll9bq2ih2EAQHy8uI8LqJbJHIMOZjd03DIQEWjh0wi1oSi\nGJrA/d6rU3RVBldgwFKGClsOQ6JoCUo4OcTq71iOUx/cBN5lly9kMra/xx8gix/V\n69VjbsTHwVslxYnyosePKKrw7ofyGFb7QNaRvZW3eN3sh1ZwFcgIQJqYznYnTHEl\n/1VlBWx8zJqBMCwCXrzWdKVcxuH2FANz\n-----END CERTIFICATE-----\n";
    @Test public void exactDerBindingRejectsAnotherCertificate() throws Exception {
        X509Certificate cert=(X509Certificate)CertificateFactory.getInstance("X.509").generateCertificate(new ByteArrayInputStream(CERT.getBytes(StandardCharsets.US_ASCII)));
        String pin=LanTlsPolicy.sha256(cert.getEncoded());
        LanTlsPolicy.verify(new X509Certificate[]{cert},pin);
        try { LanTlsPolicy.verify(new X509Certificate[]{cert},"0".repeat(64)); fail("mismatch accepted"); } catch(CertificateException expected) { }
        try { LanTlsPolicy.verify(new X509Certificate[0],pin); fail("empty chain accepted"); } catch(CertificateException expected) { }
    }
    @Test public void bindingRequiresPrivateHttpsAndExactHostPort() {
        String pin="b".repeat(64);
        URI bound=LanTlsPolicy.validate("https://192.168.1.2:8443",pin);
        assertTrue(LanTlsPolicy.matchesEndpoint(bound,"192.168.1.2",8443));
        assertFalse(LanTlsPolicy.matchesEndpoint(bound,"192.168.1.3",8443));
        assertFalse(LanTlsPolicy.matchesEndpoint(bound,"192.168.1.2",443));
        assertTrue(LanTlsPolicy.matchesEndpoint(LanTlsPolicy.validate("https://192.168.1.2",pin),"192.168.1.2",443));
        assertTrue(LanTlsPolicy.matchesEndpoint(LanTlsPolicy.validate("https://[fd00::1]:8443",pin),"fd00::1",8443));
        for (String origin:new String[]{"http://192.168.1.2:8443","https://8.8.8.8:443","https://example.com:8443","https://192.168.1.2:0","https://u@192.168.1.2:8443","https://192.168.1.2:8443?x=y","https://192.168.1.2:8443/api"}) {
            try { LanTlsPolicy.validate(origin,pin); fail(origin); } catch(IllegalArgumentException expected) { }
        }
        try { LanTlsPolicy.validate("https://192.168.1.2:8443","B".repeat(64)); fail("uppercase pin"); } catch(IllegalArgumentException expected) { }
    }
    @Test public void standardHttpsHasNoPinOverride() {
        assertFalse(LanTlsPolicy.hasPin(null)); assertFalse(LanTlsPolicy.hasPin(""));
        assertTrue(LanTlsPolicy.hasPin("b".repeat(64)));
    }
}
